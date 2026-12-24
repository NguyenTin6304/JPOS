use serde::{Deserialize, Serialize};
use std::{
    net::Ipv4Addr,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

const SERVICE_URL: &str = "http://127.0.0.1:18089/";
static BUSY: AtomicBool = AtomicBool::new(false);

struct OperationGuard;

impl OperationGuard {
    fn acquire(window: &tauri::Window) -> Result<Self, String> {
        if !cfg!(windows) || window.label() != "main" {
            return Err("Thao tác này chỉ có trên cửa sổ chính của JPOS Windows.".into());
        }
        BUSY.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "Đang có thao tác với thẻ cài đặt.".to_string())?;
        Ok(Self)
    }
}

impl Drop for OperationGuard {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupCardInput {
    ssid: String,
    wifi_password: String,
    gateway_ip: Ipv4Addr,
    gateway_port: u16,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub struct SetupCardReadback {
    #[serde(rename(deserialize = "SsId"))]
    ssid: String,
    #[serde(rename(deserialize = "Ip"))]
    gateway_ip: String,
    #[serde(rename(deserialize = "Port"), deserialize_with = "deserialize_port")]
    gateway_port: u16,
}

fn deserialize_port<'de, D: serde::Deserializer<'de>>(input: D) -> Result<u16, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Port {
        Number(u16),
        Text(String),
    }
    match Port::deserialize(input)? {
        Port::Number(value) => Ok(value),
        Port::Text(value) => value.parse().map_err(serde::de::Error::custom),
    }
}

#[derive(Deserialize)]
struct HardwareResponse {
    success: bool,
    data: Option<serde_json::Value>,
}

fn required_setting(name: &str) -> Result<String, String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| format!("Máy POS chưa được cấu hình {name}."))
}

fn validate_input(input: &SetupCardInput) -> Result<(), String> {
    if input.ssid.trim().is_empty() || input.ssid.len() > 32 || input.ssid.contains('\0') {
        return Err("SSID phải có từ 1 đến 32 byte UTF-8.".into());
    }
    if input.wifi_password.trim().is_empty() || input.wifi_password.contains('\0') {
        return Err("Vui lòng nhập mật khẩu Wi-Fi hợp lệ.".into());
    }
    if input.gateway_port == 0
        || input.gateway_ip.is_unspecified()
        || input.gateway_ip.is_loopback()
        || input.gateway_ip.is_multicast()
        || input.gateway_ip.is_link_local()
        || input.gateway_ip == Ipv4Addr::BROADCAST
    {
        return Err("Vui lòng nhập IPv4 và cổng Gateway mà đầu đọc có thể truy cập.".into());
    }
    Ok(())
}

async fn send(command: &'static str, data: Option<String>) -> Result<HardwareResponse, String> {
    let mut url = reqwest::Url::parse(SERVICE_URL).expect("valid loopback service URL");
    url.query_pairs_mut()
        .append_pair("id", &uuid::Uuid::new_v4().to_string())
        .append_pair("device", "ICCardReader")
        .append_pair("model", "CuiHua")
        .append_pair("command", command)
        .append_pair("data", data.as_deref().unwrap_or_default());

    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "Không thể khởi tạo kết nối với dịch vụ Jingjian.".to_string())?;
    let response = client.get(url).send().await.map_err(|error| {
        if error.is_connect() {
            "Không kết nối được dịch vụ phần cứng Jingjian ở cổng 18089. Hãy mở Jingjian và kiểm tra bộ ghi thẻ."
        } else {
            "Không nhận được kết quả từ bộ ghi. Hãy đọc lại thẻ trước khi thử ghi lần nữa."
        }.to_string()
    })?;
    if !response.status().is_success() {
        return Err("Dịch vụ Jingjian trả lỗi. Hãy kiểm tra bộ ghi rồi đọc lại thẻ.".into());
    }
    let body = response.json::<HardwareResponse>().await.map_err(|_| {
        "Dịch vụ Jingjian trả dữ liệu không đọc được. Hãy kiểm tra lại thẻ.".to_string()
    })?;
    if !body.success {
        return Err("Bộ ghi Jingjian báo thất bại. Hãy kiểm tra thẻ cài đặt và bộ ghi.".into());
    }
    Ok(body)
}

#[tauri::command]
pub async fn read_arcade_setup_card(window: tauri::Window) -> Result<SetupCardReadback, String> {
    let _guard = OperationGuard::acquire(&window)?;
    let response = send("ReadConfig", None).await?;
    let card = response
        .data
        .and_then(|data| serde_json::from_value::<SetupCardReadback>(data).ok())
        .ok_or_else(|| "Không đọc được cấu hình SSID, IPv4 và cổng từ thẻ.".to_string())?;
    Ok(card)
}

#[tauri::command]
pub async fn write_arcade_setup_card(
    window: tauri::Window,
    input: SetupCardInput,
) -> Result<(), String> {
    let _guard = OperationGuard::acquire(&window)?;
    validate_input(&input)?;
    let shop_id = required_setting("JPOS_ARCADE_SHOP_ID")?
        .parse::<u32>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(|| "JPOS_ARCADE_SHOP_ID phải là mã cửa hàng hợp lệ.".to_string())?;
    let data = serde_json::json!({
        "shopId": shop_id,
        "icKey": required_setting("JPOS_ARCADE_IC_KEY")?,
        "apiKey": required_setting("JPOS_ARCADE_API_KEY")?,
        "ssid": input.ssid,
        "sspw": input.wifi_password,
        "svrip": input.gateway_ip.to_string(),
        "svrport": input.gateway_port.to_string(),
    });
    send("WriteConfig", Some(data.to_string())).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readback_accepts_numeric_and_string_ports_and_omits_password() {
        for port in [serde_json::json!("1608"), serde_json::json!(1608)] {
            let result: SetupCardReadback = serde_json::from_value(serde_json::json!({
                "SsId": "Arcade test",
                "SsPassword": "private",
                "Ip": "192.168.30.61",
                "Port": port,
            }))
            .unwrap();
            assert_eq!(
                serde_json::to_value(result).unwrap(),
                serde_json::json!({
                    "ssid": "Arcade test", "gatewayIp": "192.168.30.61", "gatewayPort": 1608,
                })
            );
        }
    }

    #[test]
    fn input_accepts_lan_and_rejects_loopback_and_zero_port() {
        let mut input = SetupCardInput {
            ssid: "Arcade test".to_string(),
            wifi_password: "test-password".to_string(),
            gateway_ip: Ipv4Addr::new(192, 168, 30, 61),
            gateway_port: 1608,
        };
        assert!(validate_input(&input).is_ok());
        input.gateway_port = 0;
        assert!(validate_input(&input).is_err());
        input.gateway_port = 1608;
        input.gateway_ip = Ipv4Addr::LOCALHOST;
        assert!(validate_input(&input).is_err());
    }
}

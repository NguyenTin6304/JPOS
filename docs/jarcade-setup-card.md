# Ghi thẻ cài đặt JArcade trong JPOS

Mở Jingjian để dịch vụ phần cứng nghe trên `127.0.0.1:18089`. Kết nối bộ ghi CuiHua tại quầy. Trong JPOS Windows, đăng nhập bằng tài khoản có quyền `pos.settings.manage` tại điểm bán và mở **Cài đặt → Thẻ JArcade**.

Để ghi, quản trị viên cung cấp các biến sau cho tiến trình JPOS Windows trước khi khởi động. Lấy giá trị của đúng cửa hàng qua kênh được cấp quyền. Các biến này chỉ được đọc bởi phần native của JPOS.

| Biến môi trường | Dữ liệu |
|---|---|
| `JPOS_ARCADE_SHOP_ID` | Mã cửa hàng Baodian |
| `JPOS_ARCADE_IC_KEY` | Khóa cấu hình thẻ IC |
| `JPOS_ARCADE_API_KEY` | Khóa cấu hình API |

Dùng một thẻ cài đặt thử và giữ thẻ gốc để khôi phục. Chọn **Gateway LAN thử nghiệm** cho một đầu đọc cùng mạng với máy chạy JArcade. Kiểm tra lại IPv4 LAN vì địa chỉ có thể thay đổi theo DHCP. Chọn **Gateway Cloud** khi đầu đọc đã được phép truy cập VM qua firewall và VM đang chạy. Hai địa chỉ điền sẵn là LAN `192.168.30.61:1608` và Cloud `34.142.253.248:1608`.

Nhập SSID và mật khẩu Wi-Fi, xác nhận thẻ thử, rồi chọn **Ghi thẻ cài đặt**. Giữ thẻ trên bộ ghi và chọn **Đọc thẻ** để đối chiếu SSID, IP và cổng. Nếu thao tác ghi bị gián đoạn, đọc lại thẻ trước khi thử ghi lần nữa. Sau đó dùng thẻ thử với đúng một đầu đọc và kiểm tra kết nối qua JArcade.

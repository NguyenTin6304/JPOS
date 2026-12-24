"use client";

import { invoke, isTauri } from "@tauri-apps/api/core";
import { useRouter } from "next/navigation";
import { ScanLine } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Sidebar from "@/components/layout/Sidebar";
import SettingsTabs from "@/components/settings/SettingsTabs";
import { useSettingsAccess } from "@/features/settings/hooks/useSettingsAccess";
import { useAuth } from "@/lib/contexts/AuthContext";

const CLOUD_GATEWAY = "34.142.253.248";
const LAN_GATEWAY = "192.168.30.61";
const GATEWAY_PORT = "1608";

type Readback = { ssid: string; gatewayIp: string; gatewayPort: number };
type Feedback = { text: string; error?: boolean };

const subscribeRuntime = () => () => {};
const fieldClass = "mt-1 min-h-11 w-full rounded-xl border border-[var(--color-border)] bg-white px-3 text-sm text-[var(--color-text-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-accent)] disabled:opacity-60";
const secondaryButton = "min-h-11 rounded-xl border border-[var(--color-border)] px-4 text-sm font-semibold hover:bg-gray-50 disabled:opacity-50";

export default function ArcadeSetupCardPage() {
  const { logout, user, userDoc, isLoading } = useAuth();
  const router = useRouter();
  const { canManageGeneralSettings } = useSettingsAccess();
  const desktop = useSyncExternalStore(subscribeRuntime, isTauri, () => false);
  const [ssid, setSsid] = useState("");
  const [wifiPassword, setWifiPassword] = useState("");
  const [gatewayIp, setGatewayIp] = useState(CLOUD_GATEWAY);
  const [gatewayPort, setGatewayPort] = useState(GATEWAY_PORT);
  const [confirmed, setConfirmed] = useState(false);
  const [operation, setOperation] = useState<"read" | "write" | null>(null);
  const locked = useRef(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [readback, setReadback] = useState<Readback | null>(null);
  const canOperate = desktop && Boolean(user && userDoc) && canManageGeneralSettings;

  useEffect(() => {
    if (!isLoading && (!user || !userDoc)) router.replace("/login");
  }, [isLoading, router, user, userDoc]);

  async function run(kind: "read" | "write") {
    if (!canOperate || locked.current || (kind === "write" && !confirmed)) return;
    locked.current = true;
    setOperation(kind);
    setFeedback(null);
    setReadback(null);
    try {
      if (kind === "read") {
        const result = await invoke<Readback>("read_arcade_setup_card");
        setReadback(result);
        setFeedback({ text: "Đã đọc cấu hình thẻ hiện tại." });
      } else {
        await invoke("write_arcade_setup_card", {
          input: { ssid, wifiPassword, gatewayIp: gatewayIp.trim(), gatewayPort: Number(gatewayPort) },
        });
        setWifiPassword("");
        setFeedback({ text: "Bộ ghi báo thành công. Giữ thẻ tại chỗ và chọn Đọc thẻ để đối chiếu địa chỉ." });
      }
    } catch (error) {
      setFeedback({
        error: true,
        text: typeof error === "string" ? error : "Thao tác thất bại. Hãy kiểm tra dịch vụ phần cứng và đọc lại thẻ.",
      });
    } finally {
      locked.current = false;
      setConfirmed(false);
      setOperation(null);
    }
  }

  function handleWrite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parts = gatewayIp.trim().split(".");
    const validIp = parts.length === 4 && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
    const port = Number(gatewayPort);
    if (!validIp || !/^[0-9]+$/.test(gatewayPort) || port < 1 || port > 65535) {
      setFeedback({ error: true, text: "Nhập IPv4 hợp lệ và cổng từ 1 đến 65535." });
      return;
    }
    void run("write");
  }

  return (
    <div className="flex h-screen bg-[var(--color-background)]">
      <Sidebar onLogout={logout} />
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex items-center gap-3 border-b border-[var(--color-border)] bg-white px-5 py-3">
          <ScanLine aria-hidden="true" className="size-5 text-[var(--color-accent)]" />
          <h1 className="text-lg font-extrabold text-[var(--color-text-primary)]">Thẻ cài đặt JArcade</h1>
        </header>
        <SettingsTabs />
        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          <form onSubmit={handleWrite} className="max-w-2xl space-y-5 rounded-2xl border border-[var(--color-border)] bg-white p-5 text-sm">
            <p className="text-[var(--color-text-muted)]">
              Đặt một thẻ cài đặt thử trên bộ ghi CuiHua. Dùng Đọc thẻ để kiểm tra cấu hình hiện có hoặc đối chiếu sau khi ghi.
            </p>
            {!desktop && <p role="status">Mở ứng dụng JPOS trên Windows để thao tác với bộ ghi.</p>}
            {desktop && !canManageGeneralSettings && <p role="status">Tài khoản cần quyền quản lý cài đặt tại điểm bán.</p>}
            <fieldset disabled={!canOperate || operation !== null} className="space-y-4">
              <legend className="sr-only">Cấu hình kết nối đầu đọc</legend>
              <div className="flex flex-wrap gap-2">
                {[{ label: "Gateway Cloud", ip: CLOUD_GATEWAY }, { label: "Gateway LAN thử nghiệm", ip: LAN_GATEWAY }].map(({ label, ip }) => (
                  <button key={ip} type="button" className={secondaryButton} onClick={() => {
                    setGatewayIp(ip);
                    setGatewayPort(GATEWAY_PORT);
                    setConfirmed(false);
                  }}>{label}</button>
                ))}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="font-semibold">Tên Wi-Fi (SSID)
                  <input className={fieldClass} required autoComplete="off" value={ssid} onChange={(event) => {
                    setSsid(event.target.value);
                    setConfirmed(false);
                  }} />
                </label>
                <label className="font-semibold">Mật khẩu Wi-Fi
                  <input className={fieldClass} required type="password" autoComplete="new-password" value={wifiPassword} onChange={(event) => {
                    setWifiPassword(event.target.value);
                    setConfirmed(false);
                  }} />
                </label>
                <label className="font-semibold">IPv4 của Gateway
                  <input className={fieldClass} required spellCheck={false} value={gatewayIp} onChange={(event) => {
                    setGatewayIp(event.target.value);
                    setConfirmed(false);
                  }} />
                </label>
                <label className="font-semibold">Cổng Gateway
                  <input className={fieldClass} required inputMode="numeric" value={gatewayPort} onChange={(event) => {
                    setGatewayPort(event.target.value);
                    setConfirmed(false);
                  }} />
                </label>
              </div>
              <label className="flex min-h-11 items-center gap-3">
                <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                Xác nhận ghi đè cấu hình trên thẻ thử đang đặt trên bộ ghi.
              </label>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => void run("read")} className={secondaryButton}>
                  {operation === "read" ? "Đang đọc…" : "Đọc thẻ"}
                </button>
                <button type="submit" disabled={!confirmed} className="min-h-11 rounded-xl bg-[var(--color-accent)] px-4 text-sm font-bold text-white disabled:opacity-50">
                  {operation === "write" ? "Đang ghi…" : "Ghi thẻ cài đặt"}
                </button>
              </div>
            </fieldset>
            {feedback && <p role={feedback.error ? "alert" : "status"} className={feedback.error ? "text-red-700" : "text-[var(--color-text-primary)]"}>{feedback.text}</p>}
            {readback && (
              <dl className="grid gap-2 rounded-xl border border-[var(--color-border)] p-3 sm:grid-cols-2">
                <div><dt className="font-semibold">SSID trên thẻ</dt><dd>{readback.ssid}</dd></div>
                <div><dt className="font-semibold">Gateway trên thẻ</dt><dd>{readback.gatewayIp}:{readback.gatewayPort}</dd></div>
              </dl>
            )}
          </form>
        </div>
      </main>
    </div>
  );
}

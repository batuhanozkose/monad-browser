// Multi-channel watch notifications: ntfy (default plain text), Slack, Discord, Telegram,
// generic JSON webhook, and native OS desktop notifications (macOS / Linux / Windows).
import { spawn } from "node:child_process";

export type NotifyFormat = "auto" | "ntfy" | "slack" | "discord" | "telegram" | "json" | "os";

export type NotifyPayload = {
  event: "fired" | "auth-expired";
  name: string;
  source: string;
  condition: string;
  at: string;
  diff: string;
  previous: string;
  next: string;
  error?: string;
};

function asciiHeader(s: string): string {
  return s.replace(/[^\x20-\x7e]/g, "?");
}

function truncateUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s) <= maxBytes) return s;
  const mark = "\n… (truncated)";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(mark));
  let cut = Math.min(s.length, budget);
  while (cut > 0 && Buffer.byteLength(s.slice(0, cut)) > budget) cut--;
  return s.slice(0, cut) + mark;
}

export function detectNotifyFormat(url: string, explicit?: NotifyFormat): Exclude<NotifyFormat, "auto"> {
  if (explicit && explicit !== "auto") return explicit;
  if (url === "os" || url === "desktop") return "os";
  const low = url.toLowerCase();
  if (low.includes("hooks.slack.com")) return "slack";
  if (low.includes("discord.com/api/webhooks") || low.includes("discordapp.com/api/webhooks")) return "discord";
  if (low.includes("api.telegram.org/")) return "telegram";
  return "ntfy";
}

async function sendOsNotification(title: string, body: string): Promise<void> {
  const shortBody = body.replace(/\s+/g, " ").trim().slice(0, 220);
  const shortTitle = title.replace(/[\r\n]/g, " ").slice(0, 80);
  let cmd: string;
  let args: string[];
  if (process.platform === "darwin") {
    const script = `display notification ${JSON.stringify(shortBody)} with title ${JSON.stringify(shortTitle)}`;
    cmd = "osascript";
    args = ["-e", script];
  } else if (process.platform === "win32") {
    const ps = `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; $t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $n = $t.GetElementsByTagName('text'); $n[0].AppendChild($t.CreateTextNode(${JSON.stringify(shortTitle)})) | Out-Null; $n[1].AppendChild($t.CreateTextNode(${JSON.stringify(shortBody)})) | Out-Null; [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('monad-browser').Show([Windows.UI.Notifications.ToastNotification]::new($t))`;
    cmd = "powershell";
    args = ["-NoProfile", "-Command", ps];
  } else {
    cmd = "notify-send";
    args = [shortTitle, shortBody];
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
  });
}

export async function dispatchNotification(
  url: string,
  payload: NotifyPayload,
  format: NotifyFormat = "auto",
  timeoutMs = 10_000,
): Promise<void> {
  const kind = detectNotifyFormat(url, format);
  const title = payload.event === "auth-expired" ? `watch auth expired: ${payload.name}` : `watch: ${payload.name}`;
  const headline = payload.event === "auth-expired"
    ? `${payload.name} auth expired (${payload.error ?? "session invalid"})`
    : `${payload.name} fired (${payload.condition})`;
  const plainBody = payload.event === "auth-expired"
    ? `${headline}\n${payload.source}\nRun: mb auth capture ${payload.name} ${payload.source}`
    : `${headline}\n${payload.source}\n\n${payload.diff}\n\nprevious: ${payload.previous}\nnext: ${payload.next}`;

  if (kind === "os") {
    await sendOsNotification(title, payload.event === "auth-expired" ? (payload.error ?? "re-authentication required") : (payload.diff || payload.next));
    return;
  }

  let headers: Record<string, string>;
  let body: string;
  if (kind === "slack") {
    headers = { "Content-Type": "application/json; charset=utf-8" };
    body = JSON.stringify({ text: `*${headline}*\n${payload.source}\n\`\`\`\n${truncateUtf8(payload.diff || payload.next || payload.error || "", 2500)}\n\`\`\`` });
  } else if (kind === "discord") {
    headers = { "Content-Type": "application/json; charset=utf-8" };
    body = JSON.stringify({
      content: `**${headline}**\n${payload.source}`,
      embeds: [{
        title,
        description: truncateUtf8(payload.diff || payload.next || payload.error || "", 1800),
        color: payload.event === "auth-expired" ? 0xf59e0b : 0x22c55e,
        timestamp: payload.at,
      }],
    });
  } else if (kind === "telegram") {
    headers = { "Content-Type": "application/json; charset=utf-8" };
    body = JSON.stringify({ text: truncateUtf8(plainBody, 3800) });
  } else if (kind === "json") {
    headers = { "Content-Type": "application/json; charset=utf-8" };
    body = JSON.stringify(payload);
  } else {
    headers = {
      "Content-Type": "text/plain; charset=utf-8",
      "Title": asciiHeader(title),
      "Tags": payload.event === "auth-expired" ? "warning,key" : "eyes",
    };
    body = truncateUtf8(plainBody, 3500);
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: ac.signal });
    if (!res.ok) throw new Error(`notify returned HTTP ${res.status}`);
  } catch (e: any) {
    if (e?.name === "AbortError") throw new Error("notify timed out");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

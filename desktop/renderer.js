const api = window.vttWorker;
const byId = id => document.getElementById(id);
const notice = byId("notice");

function announce(message, error = false) {
  notice.textContent = message;
  notice.classList.toggle("error", error);
}

function connectionLabel(state) {
  return ({CONNECTED: "Đã kết nối", CONNECTING: "Đang kết nối", RECONNECTING: "Đang kết nối lại", STOPPED: "Đã dừng"})[state] || "Chưa kết nối";
}

async function refresh() {
  try {
    const {health, profile} = await api.getStatus();
    byId("runtime-status").textContent = "Đang hoạt động";
    byId("uptime").textContent = `Uptime ${Math.floor(health.uptime)} giây`;
    const worker = health.worker || {};
    const connection = worker.connection || {};
    byId("connection-status").textContent = connectionLabel(connection.state);
    byId("backend-url").textContent = worker.backendUrl || "Chưa pair thiết bị";
    byId("profile-status").textContent = profile.hasCookies ? "Sẵn sàng" : "Cần đăng nhập";
    byId("profile-message").textContent = profile.hasCookies ? "Chrome profile đã có session" : "Mở Chrome và đăng nhập Facebook";
    if (connection.state === "RECONNECTING" && connection.nextRetryAt) {
      announce(`Mất kết nối; Worker sẽ thử lại lúc ${new Date(connection.nextRetryAt).toLocaleTimeString("vi-VN")}.`);
    } else if (connection.state === "CONNECTED") {
      announce("Worker đang hoạt động và đã kết nối Backend.");
    } else if (worker.paired) {
      announce("Worker đã pair thiết bị và đang chờ kết nối Backend.");
    } else {
      announce("Worker đã sẵn sàng. Hãy tạo pairing code trên HRM để kết nối thiết bị.");
    }
  } catch (error) {
    byId("runtime-status").textContent = "Không phản hồi";
    announce(error.message || "Không đọc được trạng thái Worker", true);
  }
}

async function busy(button, action) {
  button.disabled = true;
  try { await action(); } catch (error) { announce(error.message || "Thao tác thất bại", true); }
  finally { button.disabled = false; await refresh(); }
}

byId("pair-form").addEventListener("submit", event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  busy(button, async () => {
    await api.pair({
      backendUrl: byId("backend-input").value,
      code: byId("pair-code").value,
      deviceName: byId("device-name").value
    });
    await api.connect();
    byId("pair-code").value = "";
    announce("Pair thiết bị thành công và đã bắt đầu kết nối Backend.");
  });
});

byId("open-profile").addEventListener("click", event => busy(event.currentTarget, async () => {
  await api.setupProfile(byId("profile-key").value || "default");
  announce("Chrome đã mở. Hãy đăng nhập Facebook rồi đóng Chrome để lưu profile.");
}));

byId("connect-worker").addEventListener("click", event => busy(event.currentTarget, async () => {
  await api.connect();
  announce("Đã yêu cầu Worker kết nối lại Backend.");
}));

byId("check-update").addEventListener("click", event => busy(event.currentTarget, async () => {
  const result = await api.checkForUpdates();
  announce(result.message || `Phiên bản mới nhất: ${result.version}`);
}));

api.getAppInfo().then(info => {
  byId("app-version").textContent = `v${info.version}${info.packaged ? "" : " · dev"}`;
  if (!byId("backend-input").value) byId("backend-input").value = info.defaultBackendUrl;
});
refresh();
setInterval(refresh, 5000);

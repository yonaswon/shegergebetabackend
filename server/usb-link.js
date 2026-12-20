// Restore only the enrolled USB device's loopback route after a cable reconnect.
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);

function maintainUsbLink(owner) {
  const root = path.resolve(__dirname, "..");
  const enrollment = path.join(root, "data", "usb-device.txt");
  const adb = path.join(root, ".tools", "platform-tools", "adb.exe");
  if (!fs.existsSync(adb) || !fs.existsSync(enrollment)) return;
  const serial = fs.readFileSync(enrollment, "utf8").trim();
  if (!/^[a-zA-Z0-9_-]{5,64}$/.test(serial)) return;
  const port = "tcp:4488";
  const command = async (...args) =>
    (await run(adb, args, { windowsHide: true, timeout: 5000 })).stdout;
  async function refresh() {
    if (owner) {
      try { process.kill(owner, 0); } catch { return; }
    }
    try {
      const devices = await command("devices");
      const attached = devices.split(/\r?\n/).some(line => {
        const [id, state] = line.split(/\s+/);
        return id === serial && state === "device";
      });
      if (attached) {
        const routes = await command("-s", serial, "reverse", "--list");
        if (!routes.split(/\r?\n/).some(line => line.trim().split(/\s+/).at(-2) === port))
          await command("-s", serial, "reverse", "--no-rebind", port, port);
      }
    } catch {
      // USB can disappear between discovery and binding. Retry without blocking POS.
    }
    const timer = setTimeout(refresh, 5000);
    if (!owner) timer.unref();
  }
  refresh();
}
module.exports = maintainUsbLink;
if (require.main === module && Number(process.argv[2]) > 0)
  maintainUsbLink(Number(process.argv[2]));

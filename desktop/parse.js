module.exports = function parse(body) {
  if (typeof body.base64 !== "string" || body.base64.length > 13333336)
    throw Error("Choose a PDF up to 10 MB");
  const result = require("node:child_process").spawnSync(
    "python",
    ["desktop/parse_report.py"],
    {
      input: Buffer.from(body.base64, "base64"),
      env: {
        ...process.env,
        PYTHONPATH: require("node:path").resolve(".tools"),
      },
      timeout: 30000,
      maxBuffer: 1000000,
      windowsHide: true,
    },
  );
  if (result.status !== 0) throw Error("PDF parser unavailable");
  const value = JSON.parse(result.stdout.toString());
  if (value.error) throw Error(value.error);
  return value;
};

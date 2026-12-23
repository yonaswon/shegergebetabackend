// The desktop RPC stays loopback-only. Expose only mobile RPC over the paired Wi-Fi link.
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");

function startWifi(owner) {
  const file = path.resolve(__dirname, "../data/wifi-server.json");
  if (!fs.existsSync(file)) return;
  const { host, phone, key, cert } = JSON.parse(fs.readFileSync(file, "utf8"));
  const server = https.createServer(
    { key, cert, minVersion: "TLSv1.2", requestTimeout: 30000 },
    async (req, res) => {
      const reject = (code) =>
        res.writeHead(code, { Connection: "close" }).end();
      if (
        req.socket.remoteAddress !== phone ||
        req.method !== "POST" ||
        req.url !== "/rpc" ||
        req.headers.origin
      )
        return reject(403);
      const length = Number(req.headers["content-length"]);
      if (!Number.isInteger(length) || length < 1 || length > 15000000)
        return reject(413);
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (
          !input ||
          typeof input.op !== "string" ||
          Object.hasOwn(input, "bridge") ||
          input.op === "setup"
        )
          return reject(403);
        const upstream = await fetch("http://127.0.0.1:4488/rpc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            op: input.op,
            command: input.command || {},
            token: input.token,
          }),
          signal: AbortSignal.timeout(55000),
          redirect: "error",
        });
        const result = await upstream.text();
        res
          .writeHead(upstream.status, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          })
          .end(result);
      } catch {
        reject(502);
      }
    },
  );
  // Relay only the paired phone's authenticated event channel and SMS source channel.
  server.on("upgrade",(req,socket,head)=>{
    const auth=req.headers.authorization||"",key=req.headers["sec-websocket-key"]||"",
      heartbeat=req.headers["x-gebeta-heartbeat"],path=req.url;
    if(req.socket.remoteAddress!==phone||(path!=="/events"&&path!=="/sms-source")||req.headers.origin||
       req.method!=="GET"||req.headers.upgrade?.toLowerCase()!=="websocket"||
       !/^Bearer [A-Za-z0-9_-]+=*$/.test(auth)||!/^[a-zA-Z0-9+/]{22}==$/.test(key)||head.length||
       (path==="/events"&&heartbeat!==undefined&&heartbeat!=="1"&&heartbeat!=="2"))
      return socket.destroy()
    socket.setNoDelay(true)
    const upstream=require("node:net").connect(4488,"127.0.0.1",()=>{
      upstream.setNoDelay(true)
      upstream.write(["GET "+path+" HTTP/1.1","Host: localhost","Upgrade: websocket","Connection: Upgrade",
        "Sec-WebSocket-Version: 13","Sec-WebSocket-Key: "+key,"Authorization: "+auth,...(heartbeat?["X-Gebeta-Heartbeat: "+heartbeat]:[]),"",""].join("\r\n"))
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    const kill=()=>{socket.destroy();upstream.destroy()}
    socket.on("error",kill)
    upstream.on("error",kill)
    socket.on("close",()=>{if(!upstream.destroyed)upstream.destroy()})
    upstream.on("close",()=>{
      if(!socket.destroyed){
        socket.end()
        setTimeout(()=>socket.destroy(),2000).unref()
      }
    })
  })
  server.on("connection", (socket) => {
    if (socket.remoteAddress !== phone) socket.destroy();
  });
  let starting = false;
  server.on("error", (e) => {
    starting = false;
    if (e.code !== "EADDRNOTAVAIL") console.error("Wi-Fi listener", e.code);
  });
  function listen() {
    if (owner)
      try {
        process.kill(owner, 0);
      } catch {
        process.exit(0);
      }
    if (server.listening || starting) return;
    starting = true;
    server.listen(4488, host, () => {
      starting = false;
    });
  }
  listen();
  setInterval(listen, 6000).unref();
  if (owner)
    setInterval(() => {
      try {
        process.kill(owner, 0);
      } catch {
        process.exit(0);
      }
    }, 5000);
}
module.exports = startWifi;
if (require.main === module && Number(process.argv[2]) > 0)
  startWifi(Number(process.argv[2]));

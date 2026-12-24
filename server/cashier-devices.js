const {createHash} = require("node:crypto");
const digest = value => createHash("sha256").update(value).digest("hex");
const counters = ["Main","Butcher","Both"];
function devices(db) {
  db.exec("CREATE TABLE IF NOT EXISTS cashier_devices(id TEXT PRIMARY KEY, name TEXT, scope TEXT, owner TEXT, updated INTEGER); CREATE TABLE IF NOT EXISTS cashier_grants(device TEXT, actor TEXT, role TEXT, credential TEXT, PRIMARY KEY(device,actor,role))");
  const run = (sql,...args)=>db.prepare(sql).run(...args);
  const find = id=>db.prepare("SELECT * FROM cashier_devices WHERE id=?").get(id);
  function handle(op, c, state, account) {
    const admin=account?.role==="Admin";
    const id=typeof c.secret==="string" && /^[A-Za-z0-9_-]{43}$/.test(c.secret) ? digest(c.secret) : null;
    if(op==="deviceAdmin") {
      if(!admin)throw Error("Administrator required");
      if(c.disable){
        if(!find(c.disable))throw Error("Unknown device");
        run("UPDATE cashier_devices SET scope='Disabled',owner=?,updated=? WHERE id=?",account.user,Date.now(),c.disable);
        run("DELETE FROM cashier_grants WHERE device=?",c.disable);
      }else if(c.scope){
        if(!id||!counters.includes(c.scope))throw Error("Choose a valid device role");
        run("INSERT OR REPLACE INTO cashier_devices VALUES(?,?,?,?,?)",id,String(c.name||"PC").slice(0,70),c.scope,account.user,Date.now());
        run("DELETE FROM cashier_grants WHERE device=? AND ?!='Both' AND role!=?",id,c.scope,c.scope+" cashier");
      }
      return {current:id,devices:db.prepare("SELECT * FROM cashier_devices ORDER BY updated DESC").all()};
    }
    const device=id&&find(id);
    const allowed=role=>device && ["Main cashier","Butcher cashier"].includes(role) && [role.split(" ")[0],"Both"].includes(device.scope);
    function valid(user,role) {
      const u=state.users.find(a=>a.active&&a.user===user);
      return u&&allowed(role)&&(u.roles||[u.role]).includes(role)&&u;
    }
    if(op==="deviceEnroll"){
      if(!account||!valid(account.user,account.role))throw Error("Cashier is not authorized on this device");
      run("INSERT OR REPLACE INTO cashier_grants VALUES(?,?,?,?)",id,account.user,account.role,digest(account.hash));
    }
    const grants=[];
    if(device)for(const grant of db.prepare("SELECT * FROM cashier_grants WHERE device=?").all(id)){
      const u=valid(grant.actor,grant.role);
      if(u&&digest(u.hash)===grant.credential)grants.push([grant.actor,grant.role]);
      else run("DELETE FROM cashier_grants WHERE device=? AND actor=? AND role=?",id,grant.actor,grant.role);
    }
    if(op==="devicePush"){
      if(!grants.some(([user,role])=>user===c.actor&&role===c.role))throw Error("Device or cashier disabled. Pending receipts retained for review.");
      return {user:c.actor,role:c.role};
    }
    return {scope:device?.scope||"Disabled",grants};
  }
  return {handle};
}
module.exports=devices;

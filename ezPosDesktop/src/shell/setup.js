const $=id=>document.getElementById(id);
const form=document.querySelector("form");
const pilot=window.pilot;
const busy=value=>document.querySelectorAll("button").forEach(b=>b.disabled=value);
async function enter(input) {
  busy(true);
  $("message").textContent="Verifying this register…";
  try { if(input) await pilot.login(input); else await pilot.resume(); }
  catch {
    form.elements.password.value="";
    form.elements.code.value="";
    $("message").textContent="Unable to verify access. Check the assigned server, connection, sign-in and PC code. Existing receipts stay on this PC.";
    busy(false);
  }
}
form.onsubmit=event=>{
  event.preventDefault();
  const data=Object.fromEntries(new FormData(form));
  for(const id of ["businessId","locationId","terminalId"]) data[id]=Number(data[id]);
  if(!data.code) delete data.code;
  data.reconciled=form.elements.reconciled.checked;
  void enter(data);
};
$("resume").onclick=()=>enter();
$("support").onclick=()=>pilot.support();
$("save").onclick=async()=>{
  try { await pilot.printer($("printers").value, Number($("width").value)); $("message").textContent="Printer saved."; }
  catch { $("message").textContent="Select an available receipt printer."; }
};
pilot.info().then(info=>{
  $("state").textContent="Local storage ready · v"+info.version;
  $("queue").textContent=info.pending+" pending · "+info.confirmed+" saved receipts";
  for (const [field,value] of Object.entries(info.target??{})) {
    form.elements[field].value=value;
    form.elements[field].readOnly=true;
  }
  $("resume").hidden=!info.canResume;
  for (const name of info.printers) $("printers").add(new Option(name,name,false,name===info.printer));
  $("width").value=String(info.width);
  busy(false);
}).catch(()=>{$("state").textContent="Protected storage is unavailable. Close and reopen ezPos. Keep this profile and contact support if the problem continues.";});

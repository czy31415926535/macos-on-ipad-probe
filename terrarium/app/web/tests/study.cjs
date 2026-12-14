const fs=require("node:fs"), {DatabaseSync}=require("node:sqlite"),assert=require("node:assert/strict"), run=require("./harness.cjs");
const sql=[...fs.readFileSync(__dirname+"/../../ios/Sources/Shell/StudyStore.swift","utf8").matchAll(/try query\("([^"]+)"/g)].map(m=>m[1]);
assert.equal(sql.length,14);
const db=new DatabaseSync(":memory:"); let fakeAge=0,fail=false,slow=false;
function q(i,...args){const stmt=db.prepare(sql[i]);stmt.setReturnArrays(true);return stmt.all(...args);}
const path="Demo/main.py";
async function backend({path:p,action,body,id,title,to}) {
  if (action==="snapshot" && fail) throw Error("simulated disk failure");
  let now=Date.now()+fakeAge;
  q(0);q(1);q(2);q(3,now-1800000,now);
  let data=[];
  switch(action){
    case "prune":break;
    case "snapshot":q(4,p,crypto.randomUUID(),now,title,body);q(5,p);break;
    case "history":data=q(6,p);break;
    case "read":data=q(7,p,id);break;
    case "notes":data=q(8,p);break;
    case "save":q(9,p,id,now,body);break;
    case "remove":q(10,p,id);break;
    case "rename":q(11,to,p,p,p,p);break;
    case "forgetFile":q(12,p,p,p);break;
    default:throw Error("bad call: "+action);
  }
  q(13);
  if(slow && action==="snapshot")await new Promise(r=>setTimeout(r,180));
  return JSON.stringify(data);
}
const log=(...args)=>console.log("PASS",...args);
async function main(){
await run(async({p,api,sample,messages})=>{
 const study=a=>api("study",a,path);
 const text=()=>api("text");
 const css=s=>p.locator(s), btn=t=>p.getByRole("button",{name:t,exact:true}), click=t=>btn(t).first().click();
 const count=async (s,n)=>{await p.waitForFunction(([s,n])=>document.querySelectorAll(s).length===n,[s,n])};
 const sel=()=>p.evaluate(()=>{let s=window.__editorView.state.selection.main;return [s.from,s.to]});
 await study("select"); assert.deepEqual(await sel(),[0,sample.length]);
 for(const key of ["Meta+a","Control+a"]) {
   await api("setCursor",2,5);await css(".editor .cm-content").focus();await p.keyboard.press(key);assert.deepEqual(await sel(),[0,sample.length]);
 }
 log("select button + Meta+A + Ctrl+A scoped to editor");
 await study("clear");await click("取消");assert.equal(await text(),sample);
 await study("clear");await click("清空代码");await count(".study-toast button",1);assert.equal(await text(),"");
 assert.ok(messages.some(e=>e.type==="text"&&e.path===path&&e.text===""));
 await click("撤销");assert.equal(await text(),sample);
 log("clear cancel, flush, instant undo");
 await study("clear");await click("清空代码");await count(".study-toast button",1);
 await api("open","Demo/empty.py","print(1)",false);
 await api("study","history","Demo/empty.py");await count(".study-muted",1);await click("完成");
 await api("open",path,"",false);
 await study("history");await count(".study-detail pre",1);assert.equal(await css(".study-detail pre").textContent(),sample);
 await click("恢复此版");await click("确认恢复");await count(".history",0);assert.equal(await text(),sample);
 assert.equal(JSON.parse(q(7,path,q(6,path)[0][0])[0][0]),"");
 log("30-minute history after reopen; file isolation; restore also backed up");
 await study("select");await api("insert","print('overwritten')\n");await study("history");await count(".study-detail pre",1);
 assert.equal(await css(".study-detail pre").textContent(),sample);await click("恢复此版");await click("确认恢复");await count(".history",0);assert.equal(await text(),sample);
 fail=true; await study("clear");await click("清空代码");await p.getByText("未能保存安全副本",{exact:false}).waitFor();fail=false;
 assert.equal(await text(),sample);
 log("full replacement backup; simulated storage failure aborts clear");
 slow=true; await study("clear");await click("清空代码");await api("open","Demo/switch.py","sensitive",false);await p.waitForTimeout(240);
 assert.equal(await text(),"sensitive");await api("open",path,"",false);assert.equal(await text(),sample);slow=false;
 log("tab switch during slow snapshot never edits wrong tab");
 await api("setCursor",2,4);await api("flush");await p.waitForTimeout(90);
 const before=messages.filter(e=>["changes","text"].includes(e.type)).length;
 const orig=await sel();
 await study("notes");await count(".study-muted",1);
 const tapLine=async n=>css(".study-code .cm-line").nth(n-1).tap({position:{x:36,y:8}});
 await tapLine(4);await count(".study-form:not([hidden])",1);
 assert.equal(await css(".study-target strong").textContent(),"第 3–4 行");
 const input=css(".study-form textarea");
 await input.fill("每次循环累加当前值。\n注意缩进，避免提前 return。");
 await input.press("Control+a");
 assert.deepEqual(await sel(),orig);
 assert.equal(await input.evaluate(t=>t.selectionEnd-t.selectionStart), (await input.inputValue()).length);
 await input.press("Meta+Enter");await count(".study-root article",1);
 await click("＋ 全文心得");await input.fill("先用空列表验算，再代入两个数。");await click("保存");await count(".study-root article",2);
 await p.getByRole("button",{name:"第 3–4 行",exact:true}).click();
 assert.ok(await css(".study-code").evaluate(e=>e.getBoundingClientRect().right<=document.querySelector(".study-side").getBoundingClientRect().left+1));
 log("tap nested Python block, multiline note + whole-file reflection, separate text selection, side by side");
 await css(".study-side input").fill("循环");await count(".study-root article",1);await css(".study-side input").fill("");
 await click("# 行内");await count(".study-comment",2);
 assert.ok((await css(".study-comment").allTextContents()).some(x=>x.includes("    # 每次循环")&&x.includes("\n    # 注意缩进")));
 assert.equal(await text(),sample);
 await click("完成");assert.equal(await text(),sample);assert.deepEqual(await sel(),orig);
 assert.equal(messages.filter(e=>["changes","text"].includes(e.type)).length,before);
 log("filter; indented virtual comments; no document or save events; cursor exact");
 await api("open","Demo/switch.py","",false);await api("forget",path);
 await api("open",path,sample,false);await study("notes");await count(".study-root article",2);
 await click("完成");await api("setCursor",1,1);await api("insert","# 前言\n");await study("notes");await count(".study-root article",2);
 assert.ok((await css(".anchor").allTextContents()).includes("第 4–5 行"));await click("完成");
 await api("setText",sample.replace("value += x","value += 2 * x"));await study("notes");await count(".study-root article",2);
 assert.ok((await css(".anchor").allTextContents()).some(x=>x.startsWith("待定位")));
 await click("# 行内");await count(".study-comment",1);await click("分栏");await click("重定位");await tapLine(4);await click("更新");await count(".study-form[hidden]",1);
 assert.ok((await css(".anchor").allTextContents()).includes("第 3–4 行"));
 log("notes survive uncached reopen, line drift, detached status, manual reattachment");
 await click("完成");await api("setText",sample);
 await p.evaluate(()=>window.__editorView.dispatch({selection:{anchor:0,head:window.__editorView.state.doc.line(3).from}}));
 await study("notes");await count(".study-form:not([hidden])",1);
 assert.equal(await css(".study-target strong").textContent(),"第 1–2 行");await input.fill("待完善");await click("完成");
 await study("notes");await count(".study-form:not([hidden])",1);assert.equal(await input.inputValue(),"待完善");await click("取消");
 await p.setViewportSize({width:435,height:690});await p.emulateMedia({colorScheme:"dark"});

 assert.ok(await css(".study-code").evaluate(e=>e.getBoundingClientRect().bottom<=document.querySelector(".study-side").getBoundingClientRect().top+1));
 await p.keyboard.press("Escape");await count(".review",0);
 log("selected range exclusive endpoint, session draft, compact dark layout and Escape");
 await api("open","ext:file.py","ReadOnly",true);await api("study","clear","ext:file.py");await count(".study-dialog",0);assert.equal(await text(),"ReadOnly");
 log("read-only external files excluded");
},backend);
await run(async({p,api,sample,messages})=>{
 const study=()=>api("study","notes",path);
 await study(); await p.locator(".study-root article").nth(1).waitFor();
 assert.equal(await p.locator(".study-root article").count(),2);
 await p.getByText("# 行内").click();await p.getByText("完成").click();
 assert.equal(await api("text"),sample);assert.equal(messages.filter(e=>["changes","text"].includes(e.type)).length,0);
 log("new browser process reload using persisted SQLite rows, source unchanged");
 fakeAge=1800001;
 assert.equal(JSON.parse(await backend({action:"history",path})).length,0);
 assert.equal(q(8,path).length,2);
 log("simulated 30min+1ms expiry, saved notes retained");
 const other="Demo2/main.py";
 await backend({action:"save",path:other,body:"{}",id:"b"});
 await backend({action:"rename",path:"Demo",to:"Stu%_中文"});
 assert.equal(q(8,"Stu%_中文/main.py").length,2);assert.equal(q(8,other).length,1);
 await backend({action:"forgetFile",path:"Stu%_中文"});
 assert.equal(q(8,"Stu%_中文/main.py").length,0);assert.equal(q(8,other).length,1);
 log("rename/delete path scope, Unicode and SQL wildcards");
},backend);
db.close();
}
main().catch(e=>{console.error(e);process.exitCode=1});

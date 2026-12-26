const path=require("path"), fs=require("fs"), {chromium}=require("playwright");
const sample="def total(xs):\n    value = 0\n    for x in xs:\n        value += x\n    return value\n\nprint(total([2, 3]))\n";
async function run(test,backend=()=>null,analysis=()=>[],learning=()=>null) {
 const root=process.env.EDITOR_DIST || path.resolve(__dirname,"../dist");
 const browser=await chromium.launch({headless:true, executablePath:process.env.CHROME_BIN});
 try {
 const p=await browser.newPage({viewport:{width:1040,height:670},hasTouch:true});
 const errors=[];
 p.setDefaultTimeout(3500);
 p.on("pageerror",e=>{errors.push(e.message);console.error(e.stack)});
 p.on("console",m=>{if(m.type()==="error")console.log(m.text())});
 p.on("dialog",d=>d.accept());
 const messages=[];
 await p.exposeFunction("nativePost",({op,value})=>{
  if(op==="study")return backend(value);
  if(op==="learning"||op==="learning.newFile")return learning(value,op);
  if(op==="editor.event")messages.push(value);
  if(op==="analysis")return analysis(value);
  return null;
 });
 await p.route("**/*",r=>{
   const u=new URL(r.request().url());
   if(u.origin!=="http://localhost") return r.abort();
   const f=path.resolve(root,"."+u.pathname);
   if(u.pathname==="/favicon.ico")return r.fulfill({status:204});
   if(!f.startsWith(root+path.sep)||!fs.existsSync(f)){console.log("Missing local resource",u.pathname);return r.fulfill({status:404,body:""})}
   return r.fulfill({path:f,headers:{"Cross-Origin-Opener-Policy":"same-origin","Cross-Origin-Embedder-Policy":"require-corp","Cross-Origin-Resource-Policy":"same-origin"}});
 });
 await p.addInitScript(()=>window.webkit={messageHandlers:{bridge:{postMessage:window.nativePost}}});
 await p.goto("http://localhost/editor.html");
 await p.waitForFunction(()=>!!window.__editor);
 const api=(name,...args)=>p.evaluate(([n,a])=>window.__editor.call(n,a),[name,args]);
 await api("open","Demo/main.py",sample,false);
 await test({p,api,sample,messages});
 if(errors.length)throw Error(errors.join(","));
 }finally{await browser.close()}
}
module.exports=run;

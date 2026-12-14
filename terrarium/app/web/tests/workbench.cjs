const run=require("./harness.cjs");
const fs=require("node:fs"),assert=require("node:assert/strict");
const s=fs.readFileSync(__dirname+"/../../ios/Sources/Shell/AppModel+Files.swift","utf8");
const samples=Object.fromEntries([...s.matchAll(/FileTemplate\(id: "lang-([^"]+)".*content: (".*")\),/g)].map(m=>[m[1],JSON.parse(m[2])]));
assert.equal(Object.keys(samples).length,12);
const notes=new Map();
async function store({path,action,id,body}){
 if(action==="save") notes.set(id,{path,body});
 if(action==="notes")return JSON.stringify([...notes.values()].filter(n=>n.path===path).map(n=>[n.body]));
 return "[]";
}
run(async({api,p})=>{
 const loc=s=>p.locator(s),btn=name=>p.getByRole("button",{name,exact:true});
 const log=(...v)=>console.log("PASS",...v);
 const open=async (path,source="")=>{
  await api("open",path,source,false);
  await loc('.wb-language[data-ready=yes]').waitFor();
 };
 const execute=async path=>{
  await api("workbench","run",path);
  await loc(".wb-dock:not([hidden]) .wb-stop[hidden]").waitFor({state:"attached",timeout:12000});
  const status=await loc(".wb-dock strong").innerText();
  const out=await loc(".wb-dock pre").innerText();
  assert.ok(status.startsWith("完成"),path+" "+status+" "+out);
  return out;
 };
 for (const [ext,expected] of Object.entries({js:"90",ts:"49",cpp:"15",c:"49",lua:"15",sql:"Lin  │  93"})) {
   const path="Demo/main."+ext;
   await open(path,samples[ext]);
   const actual=await execute(path);
   assert.ok(actual.includes(expected),actual);
   log("local template",ext,actual.trim().slice(0,60));
   if(ext==="cpp"){
     await btn("调试").click();await btn("下一步").waitFor();
     let trace="";
     for(let i=0;i<5;i++){
       trace+=await loc(".wb-dock pre").innerText();
       await btn("下一步").click();await btn("下一步").waitFor();
     }
     assert.match(trace,/int total = \d/);log("JSCPP stepping and variables",trace.slice(0,90));
     await btn("停止").click();
   }
 }
 await open("Demo/library.c",'#include <stdlib.h>\n#include <stdio.h>\nint main(){printf("%d\\n",atoi("123")); return 0;}\n');
 assert.match(await execute("Demo/library.c"),/123/);
 await open("Demo/loop.js","while(true){}");
 await api("workbench","run","Demo/loop.js");await btn("停止").click();
 assert.equal(await loc(".wb-dock strong").innerText(),"已停止");
 await open("Demo/io.js","console.log(readline()+':'+readline()); console.log(typeof fetch,typeof window,typeof webkit);");
 await api("workbench","run","Demo/io.js");
 await loc(".wb-dock textarea").fill("a\nb");
 assert.match(await execute("Demo/io.js"),/a:b\nundefined undefined undefined/);
 log("stop, stdin, no browser or native globals inside QuickJS");
 await open("Demo/reuse.sql","SELECT * FROM scores;");
 await api("workbench","run","Demo/reuse.sql");
 await loc(".wb-dock pre").filter({hasText:"no such table"}).waitFor();
 log("SQLite runs are independent");
 await open("Demo/problem.ts","const value: = ;");
 await loc("#editor .cm-lintRange-error, #editor .cm-lintPoint-error").first().waitFor({state:"attached"});
 log("TypeScript syntax diagnostics");
 const calls=[];
 p.on("request",r=>{if(!r.url().startsWith("http://localhost/"))calls.push(r.url())});
 await open("Demo/page.html",samples.html+'<script>window.leak=true</script><img src="https://example.invalid/a"><meta http-equiv=refresh content="0;url=https://example.invalid"><a href="https://example.invalid">test</a>');
 await api("workbench","run","Demo/page.html");
 const frame=p.frameLocator(".wb-dock iframe");
 await frame.locator("h1").waitFor();
 assert.equal(await frame.locator("h1").innerText(),"Terrarium");
 assert.equal(await frame.locator("script,a[href],img[src],meta[http-equiv=refresh]").count(),0);
 assert.equal(await frame.locator("h1").evaluate(e=>getComputedStyle(e).color),"rgb(22, 104, 88)");
 await api("replaceText","Demo/page.html","<h2>Changed</h2>");
 await frame.locator("h2").waitFor();
 assert.equal(calls.length,0);
 log("HTML preview, inline CSS, automatic updates, no active content/outbound requests");
 await open("Demo/page.css",samples.css);
 await api("workbench","run","Demo/page.css");
 await frame.locator("main").waitFor();
 assert.equal(await frame.locator("main").evaluate(e=>getComputedStyle(e).paddingTop),"16px");
 log("CSS live sample");
 const modes={java:"Java",go:"Go",rs:"Rust",swift:"Swift",kt:"Kotlin",c:"C",cs:"C#",rb:"Ruby",php:"PHP",sh:"Shell",json:"JSON",yaml:"YAML",toml:"TOML",xml:"XML",vue:"Vue",tsx:"TSX",jsx:"JSX",ps1:"PowerShell",r:"R",dart:"Dart",ts:"TypeScript",js:"JavaScript",html:"HTML",css:"CSS",lua:"Lua",sql:"SQL",cpp:"C++",unknownext:"纯文本"};
 for (const [ext,name] of Object.entries(modes)){
   await open("Demo/lang."+ext,samples[ext]||"demo");
   assert.equal(await loc(".wb-language").innerText(),name+" ⌄");
 }
 log("mode detection + lazy grammar loading",Object.keys(modes).length);
 await loc(".wb-language").click();
 const count=await loc(".wb-list button").count()-2;
 assert.ok(count>=140);
 await p.evaluate(()=>document.querySelector(".wb-dialog").close());
 for(let i=0;i<count;i++){
   await p.evaluate(i=>{
     document.querySelector(".wb-language").click();
     document.querySelectorAll(".wb-list button")[i+2].click();
   },i);
   await loc('.wb-language[data-ready=yes]').waitFor();
 }
 log("all names in the bundled picker load as editor modes",count);
 const code="function triple(x) {\n  return x * 3;\n}\nconsole.log(triple(5));\n";
 const js="Demo/triple.js";
 await open(js,code);
 await api("study","notes",js);
 await loc(".study-muted").first().waitFor();
 await loc(".study-code .cm-line").nth(1).tap({position:{x:36,y:8}});
 assert.equal(await loc(".study-target strong").innerText(),"第 1–3 行");
 await loc(".study-form textarea").fill("函数说明");await btn("保存").click();await loc(".study-root article").first().waitFor();
 await btn("＋ 全文心得").click();await loc(".study-form textarea").fill("全文");await btn("保存").click();
 await loc(".study-root article").nth(1).waitFor();
 await btn("// 行内").click();
 assert.match((await loc(".study-comment").allTextContents()).join(" "),/\/\/ 函数说明/);
 await btn("完成").click();assert.equal(await api("text"),code);
 await open("Demo/use.js","tri");await api("setCursor",1,4);
 await api("workbench","palette","Demo/use.js");await p.getByText("显示补全").click();
 await loc(".cm-tooltip-autocomplete").getByText("triple",{exact:true}).first().waitFor();
 log("JavaScript block notes, virtual comments and same-folder symbol suggestions");
 await api("forget",js);await open(js,code);await api("study","notes",js);
 await loc(".study-root article").nth(1).waitFor();await btn("完成").click();assert.equal(await api("text"),code);
 log("uncached reload notes and exact source");
 await open("Demo/sample.lab","console.log(21*2)");
 await loc(".wb-language").click();
 await loc(".wb-dialog input").fill("JavaScript");
 await loc(".wb-dialog input").press("Enter");
 await loc('.wb-language[data-ready=yes]').waitFor();
 assert.equal(await execute("Demo/sample.lab"),"42\n");
 await open("Demo/two.lab","console.log(29)");
 assert.equal(await loc(".wb-language").innerText(),"JavaScript ⌄");
 assert.equal(await loc(".wb-dock").isVisible(),false);
 await loc("#editor .cm-content").focus();
 await p.keyboard.press("Control+Shift+p");
 await loc(".wb-list button").filter({hasText:"自定义语言与片段"}).click();
 await loc(".wb-dialog select").selectOption("8");
 await loc(".wb-dialog input").first().fill("quartz");
 await loc(".wb-dialog input").last().fill("qlog");
 await loc(".wb-dialog textarea").fill("console.log(#{value});");
 await loc(".wb-dialog button.wb-primary").click();
 await loc('.wb-language[data-ready=yes]').waitFor();
 assert.equal(await p.evaluate(()=>window.__editorView.state.tabSize),8);
 await api("setCursor",1,1);
 await api("insert","qlo");
 await api("workbench","palette","Demo/two.lab");await p.getByText("显示补全").click();
 await loc(".cm-tooltip-autocomplete").getByText("qlog",{exact:true}).first().waitFor();
 await api("command","undo");
 assert.equal(await api("text"),"console.log(29)");
 log("keyboard palette, custom indent + snippets, undo intact");
 await api("renamePath","Demo/two.lab","Demo/two.py");
 assert.equal(await loc(".wb-language").innerText(),"Python");
 await api("renamePath","Demo/two.py","Demo/two.rs");
 await loc('.wb-language[data-ready=yes]').waitFor();
 assert.equal(await loc(".wb-language").innerText(),"Rust ⌄");
 log("custom extension mapping, automatic mode on rename");
 const requests=[];
 await p.route("https://runner.invalid/**",async r=>{
   const req=r.request(),post=req.method()==="POST";
   requests.push(post?req.postDataJSON():req.method());
   await r.fulfill({json:post?{token:"test-id"}:{status:{id:3,description:"Accepted"},stdout:"OK"},headers:{"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"content-type","Cross-Origin-Resource-Policy":"cross-origin"}});
 });
 await api("workbench","run","Demo/two.rs");
 await loc(".wb-list button").filter({hasText:"远程运行"}).click();
 await loc(".wb-dialog input").first().fill("https://runner.invalid");
 await loc(".wb-dialog input").last().fill("42");
 await btn("检查发送内容").click();
 assert.deepEqual(requests,[]);
 await btn("仅发送本次").click();await loc(".wb-dock pre").filter({hasText:"Accepted"}).waitFor({timeout:6500});
 assert.deepEqual(requests,[{source_code:"console.log(29)",language_id:42,stdin:""},"GET"]);
 log("simulated Judge0 consent, payload allowlist, polling; no real server");
},store).catch(e=>{console.error(e);process.exitCode=1});

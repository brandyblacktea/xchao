/** 第八轮独立诊断：真实PG正常迁移、旧错标副本预检/修复、比例边界及字节保全。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { isPortraitRatio } from "@/lib/portrait/core";

const url=process.env.DATABASE_URL;
if(!url || !["localhost","127.0.0.1","[::1]"].includes(new URL(url).hostname))throw new Error("仅允许本机隔离数据库");
const sql=postgres(url,{max:2,prepare:false});
const db=drizzle(sql);
let checks=0;
function check(name:string,value:boolean){assert(value,name);checks++;console.log("PASS "+name)}
const userId="00000000-0000-0000-0000-000000000001",saveId="11111111-1111-1111-1111-111111111111";
const call=(file:string,args:string[]=[])=>{
 try{return {status:0,out:execFileSync("node_modules/.bin/tsx",[file,...args],{encoding:"utf8",timeout:30000})}}
 catch(e){const err=e as {status?:number;stdout?:string};return {status:err.status,out:err.stdout??""}}
};
try{
 const folder=await mkdtemp(path.join(tmpdir(),"xchao-r8-pg-mig-"));
 await cp("drizzle/meta",path.join(folder,"meta"),{recursive:true});
 for(const f of await readdir("drizzle"))if(/^000[0-7]_.*\.sql$/.test(f))await cp(path.join("drizzle",f),path.join(folder,f));
 const journal=JSON.parse(await readFile("drizzle/meta/_journal.json","utf8"));journal.entries=journal.entries.filter((e:{idx:number})=>e.idx<=7);
 await writeFile(path.join(folder,"meta/_journal.json"),JSON.stringify(journal));
 await migrate(db,{migrationsFolder:folder});
 await sql`insert into app_user(id,email)values(${userId},'r8-upgrade@test.invalid')`;
 await sql`insert into save(id,user_id,name,rules_version)values(${saveId},${userId},'审阅旧库','synthetic')`;
 const world=Buffer.from(JSON.stringify({turn:1,org_ext:{schemaVersion:1,revision:1,characters:[{id:"c_stable",engineName:"苏婉诗",status:"active"}],units:[],positions:[],appointments:[],powers:[],grants:[],restrictions:[],requirements:[],flowRoles:[],legacyBindings:[]}}));
 for(const [p,content] of [["world.json",world],["portraits/a.png",Buffer.from("审阅原始字节A")],["portraits/b.png",Buffer.from("审阅原始字节B")]] as const)
  await sql`insert into save_file(save_id,path,content,size,sha256)values(${saveId},${p},${content},${content.length},'synthetic')`;
 await sql`insert into portrait(save_id,character_key,outfit,path,width,height,selected,source)values(${saveId},'苏婉诗','朝服','portraits/a.png',600,1000,true,'manual'),(${saveId},'c_stable','朝服','portraits/b.png',600,910,false,'upload')`;
 const original=await sql`select path,encode(content,'hex') as bytes from save_file order by path`;
 await migrate(db,{migrationsFolder:"drizzle"});
 const rows=await sql`select * from portrait order by path`;
 check("正常migrator将合法图保留为active",rows[1]!.status==='active'&&rows[1]!.selected);
 check("姓名与稳定ID同人物归一",rows.every(r=>r.character_id==='c_stable'));
 check("保留全部原始媒体与世界字节",JSON.stringify(await sql`select path,encode(content,'hex') as bytes from save_file order by path`)===JSON.stringify(original));
 for(const [w,h] of [[600,910],[600,1000],[196,300],[204,300],[195,300],[205,300],[0,300],[-2,-3],[1024,1536]]){
  const [r]=await sql`select portrait_ratio_ok(${w},${h}) as ok`;
  check(`真实PG与应用比例语义一致 ${w}×${h}`,r!.ok===isPortraitRatio({width:w!,height:h!}));
 }
 await sql.begin(async tx=>{
  await tx`drop index portrait_save_character_combo_active_key`;
  await tx`update portrait set status=case when path='portraits/a.png' then 'active' else 'duplicate' end,selected=(path='portraits/a.png'),duplicate_of=case when path='portraits/a.png' then null else ${rows[0]!.id}::uuid end,source=case when path='portraits/a.png' then 'manual' else 'upload' end,duplicate_reason=case when path='portraits/a.png' then null else 'R17-5:same_combo' end`;
  await tx`create unique index portrait_save_character_combo_active_key on portrait(save_id,character_id,outfit,expression,state) where status='active'`;
 });
 const preview=call("scripts/preflight-portrait-identity.ts",["--json"]);
 check("旧错标副本只读预演明确列出恢复",preview.status===2&&JSON.parse(preview.out).restoreRows===1);
 const applied=call("scripts/repair-portrait-identity.ts",["--apply","--json"]);
 check("正式修复入口事务恢复旧错标",applied.status===0&&JSON.parse(applied.out).applied===true);
 const again=call("scripts/repair-portrait-identity.ts",["--apply","--json"]);
 check("修复重复执行幂等",again.status===0&&JSON.parse(again.out).conflictGroups===0);
 check("修复未触碰世界及图片字节",JSON.stringify(await sql`select path,encode(content,'hex') as bytes from save_file order by path`)===JSON.stringify(original));
 check("修复仍只保留一张可用active",(await sql`select count(*)::int as n from portrait where status='active' and portrait_ratio_ok(width,height)`)[0]!.n===1);
 console.log(`${checks}/${checks} 通过`);
}finally{await sql.end()}

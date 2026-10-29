/** 独立本机UI验收的合成角色/长聊天fixture，不访问模型。 */
import { readFileSync } from "node:fs";
import { getDb } from "@/db";
import { conversation, message } from "@/db/schema";
import { loadDir } from "@/engine-client/dir";
import { uploadPortrait } from "@/lib/portrait/store";
import { DEFAULT_USER_ID } from "@/auth/user";
const url=process.env.DATABASE_URL;
if(!url||new URL(url).hostname!=="127.0.0.1")throw new Error("仅允许本机隔离数据库");
const id=process.env.REVIEW_SAVE_ID;
const image=process.env.REVIEW_IMAGE_FILE;
if(!id||!image)throw new Error("须给REVIEW_SAVE_ID与REVIEW_IMAGE_FILE合成fixture");
const db=getDb();const dir=await loadDir(db,id);const w=JSON.parse(dir['world.json']!.toString());
const c=w.org_ext.characters.find((x:{engineName:string})=>x.engineName==='苏婉诗');
const c2=w.org_ext.characters.find((x:{engineName:string})=>x.engineName==='秦惊鸿');
for(const char of [c,c2])await uploadPortrait({saveId:id,userId:DEFAULT_USER_ID,characterKey:char.id,bytes:readFileSync(image),outfit:'审阅朝服',select:true});
const [chat]=await db.insert(conversation).values({userId:DEFAULT_USER_ID,saveId:id,characterId:c.id,characterName:c.engineName}).returning();
for(let i=0;i<12;i++)await db.insert(message).values({userId:DEFAULT_USER_ID,saveId:id,conversationId:chat!.id,role:i%2?'character':'player',characterId:i%2?c.id:null,body:'本地合成验收长消息，验证内部滚动与布局。'.repeat(70),seq:i+1,summonNo:1,roundNo:Math.floor(i/2)+1,idempotencyKey:'r8-layout-'+i,status:'done'});
console.log(JSON.stringify({id,characterId:c.id,otherCharacterId:c2.id}));process.exit(0);

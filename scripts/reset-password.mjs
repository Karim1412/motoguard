import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import readline from 'node:readline';
const email=(process.argv[2]||'').trim().toLowerCase();
if(!email||!process.stdin.isTTY){console.error('Run in an interactive terminal: node scripts/reset-password.mjs EMAIL');process.exit(1);}
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),db=new DatabaseSync(path.join(process.env.MOTOGUARD_DATA||path.join(root,'runtime'),'motoguard.sqlite'));
const member=db.prepare('SELECT id FROM members WHERE email=?').get(email);if(!member){console.error('No such local member.');db.close();process.exit(1);}
function secret(prompt){process.stdout.write(prompt);readline.emitKeypressEvents(process.stdin);process.stdin.setRawMode(true);process.stdin.resume();return new Promise(resolve=>{let value='';const onKey=(s,key)=>{if(key?.ctrl&&key.name==='c'){process.stdin.setRawMode(false);process.exit(1);}if(key?.name==='return'){process.stdin.off('keypress',onKey);process.stdin.setRawMode(false);process.stdout.write('\n');resolve(value);}else if(key?.name==='backspace')value=value.slice(0,-1);else if(s&&!key?.ctrl&&!key?.meta&&!s.includes('\x1b'))value+=s;};process.stdin.on('keypress',onKey);});}
const password=await secret('New password (hidden, at least 10 characters): '),confirmation=await secret('Confirm password (hidden): ');if(password!==confirmation||password.length<10){console.error('Passwords must match and contain at least 10 characters.');db.close();process.exit(1);}
const salt=crypto.randomUUID(),key=await crypto.subtle.importKey('raw',new TextEncoder().encode(password),'PBKDF2',false,['deriveBits']),bits=await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:new TextEncoder().encode(salt),iterations:100000},key,256),hash=salt+':'+Buffer.from(bits).toString('hex');
db.exec('BEGIN');try{db.prepare('UPDATE members SET password=? WHERE id=?').run(hash,member.id);db.prepare('DELETE FROM sessions WHERE member_id=?').run(member.id);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}db.close();console.log('Password updated; previous sessions revoked.');process.stdin.pause();

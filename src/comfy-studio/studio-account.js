// Identity always comes from AccountStore, never from the owner ID in the browser.
import {createHash} from 'node:crypto';
export function studioAccount(req,accounts,origin){
 const token=/^Bearer ([^\s]+)$/.exec(req.headers.authorization||'')?.[1]||'';
 const current=()=>token?String(accounts.user(token)?.id||''):'';
 const sessionId=token?createHash('sha256').update('studio-session:'+token).digest('hex').slice(0,24):'';
 return {origin,current,sessionId};
}
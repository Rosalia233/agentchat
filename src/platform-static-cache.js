import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import {promisify} from 'node:util';

const gzip=promisify(zlib.gzip);
const brotli=promisify(zlib.brotliCompress);
const cache=new Map();
const pending=new Map();
const maxBytes=32*1024*1024;
let bytes=0;

// Share a cold read/compression among windows. Bound both retained bytes and
// pending native compression jobs. The HTTP handler can always stream raw.
export async function getCompressedStaticBody(file,stat,encoding) {
  const key=[file,stat.size,stat.mtimeMs,stat.ctimeMs,encoding].join('\0');
  if(cache.has(key))return cache.get(key);
  if(pending.has(key))return pending.get(key);
  if(pending.size>=8)return null;
  const job=(async()=>{
    const raw=await fs.readFile(file);
    if(raw.length!==stat.size)return null;
    const body=encoding==='br'
      ? await brotli(raw,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:5}})
      : await gzip(raw,{level:6});
    if(body.length>=raw.length || body.length>maxBytes)return null;
    while(cache.size>=400 || bytes+body.length>maxBytes){
      const oldest=cache.keys().next().value;
      bytes-=cache.get(oldest).length;
      cache.delete(oldest);
    }
    bytes+=body.length;
    cache.set(key,body);
    return body;
  })();
  pending.set(key,job);
  try {return await job;} finally {pending.delete(key);}
}

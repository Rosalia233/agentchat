export class BoundedRamCache {
  constructor({maxBytes=64*1024*1024,maxEntryBytes=2*1024*1024,maxEntries=512}={}){this.maxBytes=maxBytes;this.maxEntryBytes=maxEntryBytes;this.maxEntries=maxEntries;this.bytes=0;this.items=new Map();}
  delete(key){const old=this.items.get(key);if(old){this.bytes-=old.bytes;this.items.delete(key);}}
  get(key,now=Date.now()){const item=this.items.get(key);if(!item)return null;if(item.expires<=now){this.delete(key);return null;}this.items.delete(key);this.items.set(key,item);return item.value;}
  set(key,value,{ttlMs=60000}={}){const bytes=Buffer.isBuffer(value)?value.byteLength:Buffer.byteLength(value);this.delete(key);if(bytes>this.maxEntryBytes||bytes>this.maxBytes)return false;const now=Date.now();for(const[k,v]of this.items)if(v.expires<=now)this.delete(k);while(this.bytes+bytes>this.maxBytes||this.items.size>=this.maxEntries)this.delete(this.items.keys().next().value);this.items.set(key,{value,bytes,expires:now+ttlMs});this.bytes+=bytes;return true;}
}

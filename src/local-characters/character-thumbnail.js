import {parentPort,workerData} from 'node:worker_threads';
import {squareThumb} from '../platform-image.js';
import {readFileSync} from 'node:fs';

// Decode and resize off the chat server's event loop.
if(parentPort && workerData?.characterAvatar){
  try{
    const data=readFileSync(workerData.characterAvatar);
    parentPort.postMessage(squareThumb(data,80,{autoCrop:false}));
  }catch{parentPort.postMessage(null)}
}

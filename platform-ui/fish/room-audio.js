const RoomAudio=(()=>{
  let context,ambience,muted=localStorage.getItem('fish-audio-muted')==='true',lastActor=null,lastPoint=null,stepDistance=0,lastStep=0;
  function tone(c,freq,duration,volume,time,type='sine',end=freq){const o=c.createOscillator(),g=c.createGain();o.type=type;o.frequency.setValueAtTime(freq,time);o.frequency.exponentialRampToValueAtTime(Math.max(20,end),time+duration);g.gain.setValueAtTime(volume,time);g.gain.exponentialRampToValueAtTime(.0001,time+duration);o.connect(g).connect(c.destination);o.start(time);o.stop(time+duration);}
  function noise(c,duration,volume,time,frequency,q=.8){const buffer=c.createBuffer(1,Math.ceil(c.sampleRate*duration),c.sampleRate),data=buffer.getChannelData(0);for(let i=0;i<data.length;i++)data[i]=(Math.random()*2-1)*Math.exp(-i/data.length*5);const source=c.createBufferSource(),filter=c.createBiquadFilter(),gain=c.createGain();source.buffer=buffer;filter.type='bandpass';filter.frequency.value=frequency;filter.Q.value=q;gain.gain.setValueAtTime(volume,time);source.connect(filter).connect(gain).connect(c.destination);source.start(time);source.stop(time+duration);}
  function stone(c,t,complete=false){
    // Broad contact transient plus inharmonic steel/stone modes, never a frequency sweep.
    noise(c,.025,.32,t,4300,.7);noise(c,.065,.14,t,1250,.55);
    for(const [f,d,v]of [[1770,.065,.055],[2920,.092,.052],[4310,.045,.032],[6180,.026,.016]])tone(c,f,d,v,t,'sine');
    if(complete)for(let i=0;i<5;i++){const at=t+.075+i*.029;noise(c,.07,.075-i*.009,at,1600+i*510,.7);tone(c,2150+i*417,.032,.022,at);}
  }
  function impact(c,t,kind,complete){if(kind==='pick'){stone(c,t,complete);return;}if(kind==='scythe'){noise(c,.16,.12,t,2300,.4);return;}noise(c,.09,.16,t,670,.6);tone(c,175,.09,.09,t,'triangle',145);if(complete)for(let i=0;i<4;i++)noise(c,.09,.055,t+.1+i*.035,600+i*100);}
  function makeAmbience(c){const master=c.createGain();master.gain.value=0;master.connect(c.destination);
    function layer(frequency,type){const b=c.createBuffer(1,c.sampleRate*6,c.sampleRate),d=b.getChannelData(0);let brown=0;for(let i=0;i<d.length;i++){const n=Math.random()*2-1;brown=(brown+n*.025)/1.025;d[i]=type==='lowpass'?brown*4:n;}const src=c.createBufferSource(),filter=c.createBiquadFilter(),gain=c.createGain();src.buffer=b;src.loop=true;filter.type=type;filter.frequency.value=frequency;filter.Q.value=.55;gain.gain.value=0;src.connect(filter).connect(gain).connect(master);src.start();return gain;}
    return{master,wind:layer(550,'lowpass'),rain:layer(3100,'highpass')};
  }
  async function unlock(){try{if(context?.state==='closed'){context=null;ambience=null;}context||=new(window.AudioContext||window.webkitAudioContext)();if(context.state==='suspended')await context.resume();ambience||=makeAmbience(context);}catch{}}
  window.addEventListener('pointerdown',unlock,{passive:true});window.addEventListener('keydown',unlock,{passive:true});
  function update(dt,{actor,scene='房间',weather='sun'}={}){
    if(!context||context.state!=='running'||!ambience)return;
    const now=context.currentTime,outside=['后院','小镇','林地','公园'].includes(scene),rain=weather==='rain',audible=!muted&&!document.hidden;
    ambience.master.gain.setTargetAtTime(audible?1:0,now,.15);
    const breeze=.75+.25*Math.sin(now*.23)+.08*Math.sin(now*.071);
    ambience.wind.gain.setTargetAtTime((outside?.055:scene==='采石场'?.008:.003)*breeze,now,1.2);
    ambience.rain.gain.setTargetAtTime(rain?(outside?.026:.006):0,now,1.2);
    if(actor!==lastActor||!lastPoint){lastActor=actor;lastPoint=actor?{x:actor.x,y:actor.y}:null;stepDistance=0;return;}
    const moved=Math.hypot((actor.drawX??actor.x)-lastPoint.x,(actor.drawY??actor.y)-lastPoint.y);lastPoint={x:actor.drawX??actor.x,y:actor.drawY??actor.y};
    if(!audible||actor.held||actor.lifted||!(actor.walk||actor.walking)||moved>60){stepDistance=0;return;}
    stepDistance+=moved;const stride=outside||scene==='采石场'?65:48;
    if(stepDistance>=stride&&now-lastStep>.18){stepDistance%=stride;lastStep=now;if(scene==='房间'||scene==='店内'||scene==='好友家'){noise(context,.055,.045,now,700,.6);tone(context,145,.035,.018,now,'triangle',125);}else if(scene==='采石场'){noise(context,.045,.035,now,2050);tone(context,1210,.025,.009,now);}else noise(context,.07,.055,now,1050,.4);}
  }
  document.addEventListener('visibilitychange',()=>{if(ambience&&context)ambience.master.gain.setTargetAtTime(muted||document.hidden?0:1,context.currentTime,.1);});
  async function hit(kind,complete=false){if(muted||document.hidden)return;await unlock();if(context?.state==='running')impact(context,context.currentTime,kind,complete);}
  async function preview(kind='pick',complete=false){const c=new OfflineAudioContext(1,22050,44100);impact(c,0,kind,complete);const rendered=await c.startRendering();return Array.from(rendered.getChannelData(0));}
  return{hit,unlock,update,preview,get muted(){return muted;},toggle(){muted=!muted;localStorage.setItem('fish-audio-muted',String(muted));if(ambience&&context)ambience.master.gain.setTargetAtTime(muted?0:1,context.currentTime,.08);return muted;}};
})();


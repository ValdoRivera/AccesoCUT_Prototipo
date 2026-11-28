const fs=require('fs');const SR=44100,DUR=70,N=SR*DUR,BEAT=.5;
const L=new Float32Array(N),R=new Float32Array(N);
const hz=m=>440*Math.pow(2,(m-69)/12);
const add=(t,fn,len,gain,pan=0)=>{const s=Math.floor(t*SR),n=Math.floor(len*SR);for(let i=0;i<n&&s+i<N;i++){const v=fn(i/SR,i/n)*gain;L[s+i]+=v*(1-pan)*.5+v*.5;R[s+i]+=v*(1+pan)*.5*1+v*.5-v*.5+0;L[s+i]-=v*.5*(1+pan)*0;}};
// stereo-safe add
function put(t,len,gain,pan,fn){const s=Math.floor(t*SR),n=Math.floor(len*SR);const gl=gain*Math.cos((pan+1)*Math.PI/4),gr=gain*Math.sin((pan+1)*Math.PI/4);for(let i=0;i<n&&s+i<N&&s+i>=0;i++){const v=fn(i/SR,i/n);L[s+i]+=v*gl;R[s+i]+=v*gr}}
const sine=(f,t)=>Math.sin(2*Math.PI*f*t);
const chords=[[57,60,64],[53,57,60],[48,52,55],[55,59,62]]; // Am F C G
const roots=[45,41,36+12-12+0,43];roots[2]=36;
const chordAt=t=>Math.floor(t/2)%4;
// pad: per bar, detuned soft saw (few harmonics)
for(let bar=0;bar<35;bar++){const t0=bar*2,c=chords[bar%4];
 for(const m of c){for(const det of[-.07,.07]){const f=hz(m)*Math.pow(2,det/12);
  put(t0-.15,2.6,.045,det*8,(t,u)=>{const env=Math.min(1,t/.9)*Math.min(1,(2.6-t)/.9);let v=0;for(let h=1;h<=5;h++)v+=Math.sin(2*Math.PI*f*h*t)/(h*h);return v*env*(.8+.2*Math.sin(t*1.3))})}}}
// kick (soft) with sidechain list
const kicks=[];for(let b=20;b<132;b++){kicks.push(b*BEAT)} // beats from 10s to 66s
for(const t of kicks)put(t,.35,.55,0,(tt,u)=>{const f=50+90*Math.exp(-tt*28);return Math.sin(2*Math.PI*f*tt*1)*Math.exp(-tt*9)});
// bass 8ths from 10s
for(let b=20;b<132;b+=1){const t=b*BEAT;const c=chordAt(t);const f=hz(roots[c]+12*(b%2?0:0));
 put(t+.25,.22,.22,0,(tt)=>Math.sin(2*Math.PI*f*tt)*Math.exp(-tt*7)+.3*Math.sin(2*Math.PI*f*2*tt)*Math.exp(-tt*12));
 put(t,.4,.26,0,(tt)=>Math.sin(2*Math.PI*f*tt)*Math.exp(-tt*5))}
// hats offbeat from 20s
let seed=1;const rnd=()=>(seed=(seed*1664525+1013904223)%4294967296)/4294967296-.5;
for(let b=40;b<132;b++){const t=b*BEAT+.25;let y=0;put(t,.07,.05,.3,(tt,u)=>{const n=rnd();const o=n-y;y=n;return o*Math.exp(-tt*60)})}
// arp pluck 8ths from 10s, mild; delay echo added later by master delay
for(let b=20;b<132;b++){const t=b*BEAT,c=chordAt(t),ch=chords[c];const pat=[0,1,2,1,0,2,1,2];const m=ch[pat[b%8]]+24;const f=hz(m);
 const g=t<20?.05:.07;put(t,.5,g,(b%2?-.4:.4),(tt)=>(Math.sin(2*Math.PI*f*tt)+.35*Math.sin(2*Math.PI*f*2*tt))*Math.exp(-tt*9))}
// sub drone intro 0-10 : soft heartbeat tick on bars
for(let b=0;b<20;b++)put(b*BEAT*2*1,.3,.12,0,(tt)=>Math.sin(2*Math.PI*45*tt)*Math.exp(-tt*8)*(b<4?.6:1));
// transitions: reverse-noise swell 1s before + sub boom at cut
for(const cut of[10,20,31,43,55,62]){let y=0;put(cut-1.5,1.5,.10,0,(tt,u)=>{const n=rnd();y+=(n-y)*(.02+.4*u*u);return y*u*u*3});
 put(cut,1.4,.5,0,(tt)=>Math.sin(2*Math.PI*(38+30*Math.exp(-tt*6))*tt)*Math.exp(-tt*3.2))}
// event sfx
const chime=(t,m1,m2)=>{for(const [m,g] of[[m1,.09],[m2,.07]])put(t,1.4,g,0,(tt)=>Math.sin(2*Math.PI*hz(m)*tt)*Math.exp(-tt*3.2))};
chime(26.0,81,88);chime(37.5,76,83);chime(52.5,81,84);
put(29.5,.4,.08,0,tt=>Math.sin(2*Math.PI*hz(88)*tt)*Math.exp(-tt*10));
put(39.5,.7,.35,0,tt=>(Math.sin(2*Math.PI*(70-20*tt)*tt)+.3*rnd())*Math.exp(-tt*6));
for(const k of[0,.25,.5,.75])put(47.5+k,.2,.07,0,tt=>Math.sin(2*Math.PI*hz(k%.5?76:69)*tt)*Math.exp(-tt*8));
put(59.5,.12,.06,.2,tt=>rnd()*Math.exp(-tt*50));
// master: filtered echo (dotted 8th) + reverb-ish taps
function fx(ch,other){const out=new Float32Array(N);let lp=0;
 const taps=[[.375,.28],[.75,.18],[.131,.12],[.197,.1],[.29,.08]];
 for(let i=0;i<N;i++){let v=ch[i];for(const[d,g]of taps){const j=i-Math.floor(d*SR*(ch===L?1:1.07));if(j>=0)v+=out[j]*0+ch[j]*g}out[i]=v}
 return out}
const wl=fx(L,R),wr=fx(R,L);
// gentle lowpass + fade + normalize
let pk=0;const A=.55;let a=0,b2=0;
for(let i=0;i<N;i++){const t=i/SR;const f=Math.min(1,t/1.5)*Math.min(1,(DUR-t)/3.5);
 // sidechain duck pad slightly on beat: approximate by global duck from kick phase
 const ph=(t%BEAT)/BEAT;const duck=t>=10&&t<66?1-.25*Math.exp(-ph*6):1;
 a+=(wl[i]-a)*A;b2+=(wr[i]-b2)*A;L[i]=a*f*duck;R[i]=b2*f*duck;pk=Math.max(pk,Math.abs(L[i]),Math.abs(R[i]))}
const sc=.8/pk;const buf=Buffer.alloc(N*4);for(let i=0;i<N;i++){buf.writeInt16LE(Math.max(-32767,Math.min(32767,Math.round(L[i]*sc*32767))),i*4);buf.writeInt16LE(Math.max(-32767,Math.min(32767,Math.round(R[i]*sc*32767))),i*4+2)}
const h=Buffer.alloc(44);h.write('RIFF',0);h.writeUInt32LE(36+buf.length,4);h.write('WAVEfmt ',8);h.writeUInt32LE(16,16);h.writeUInt16LE(1,20);h.writeUInt16LE(2,22);h.writeUInt32LE(SR,24);h.writeUInt32LE(SR*4,28);h.writeUInt16LE(4,32);h.writeUInt16LE(16,34);h.write('data',36);h.writeUInt32LE(buf.length,40);
fs.writeFileSync('music.wav',Buffer.concat([h,buf]));console.log('ok peak',pk,'scale',sc);

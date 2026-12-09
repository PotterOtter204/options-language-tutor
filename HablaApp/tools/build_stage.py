#!/usr/bin/env python3
"""Build the app's character stage (Habla/Resources/Stage/stage.html) from the Tinta 3D v2 study.

The study page is the source of truth for the characters, sets, plate shader and acting. This
script lifts that engine out of the study board, points it at the bundled three.js, and replaces
the board UI with one full-view canvas and a small `window.Habla` API the native app drives.

    python3 HablaApp/tools/build_stage.py                       # the default characters → stage.html
    python3 HablaApp/tools/build_stage.py --src STUDY --out OUT  # any other study page (a variant)

A study may define `const STAGE_RATE={pose:12,draw:24}` in its engine to change how often the
puppet is re-posed and the plate redrawn (default: posed on twos at 12 fps, drawn at 24 fps).
"""
import argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ap = argparse.ArgumentParser()
ap.add_argument("--src", type=Path, default=ROOT / "mockups/papel-characters/tinta3d-v2/index.html")
ap.add_argument("--out", type=Path, default=ROOT / "HablaApp/Habla/Resources/Stage/stage.html")
args = ap.parse_args()
SRC, OUT = args.src.resolve(), args.out.resolve()

lines = SRC.read_text(encoding="utf-8").split("\n")
start = next(i for i, l in enumerate(lines) if l.startswith("const Q=new URLSearchParams"))
end = next(i for i, l in enumerate(lines) if l.startswith("const ACT="))
engine = "\n".join(lines[start : end + 1])


def swap(old: str, new: str, count: int = 1) -> None:
    global engine
    if engine.count(old) < count:
        raise SystemExit(f"stage build: expected text not found in the study page: {old[:70]!r}")
    engine = engine.replace(old, new)


# One on-screen canvas at the view's own size instead of a fixed offscreen one copied to 2D canvases
swap("const SS=2, PI=Math.PI", "let SS=2; const PI=Math.PI")
swap("const MAXW=2080,MAXH=1200;\n", "")
swap(
    "const renderer=new THREE.WebGLRenderer({antialias:false,alpha:false,preserveDrawingBuffer:true});",
    "const renderer=new THREE.WebGLRenderer({antialias:false,alpha:false,canvas:document.getElementById('cv'),powerPreference:'high-performance',preserveDrawingBuffer:FROZEN});",
)
swap("renderer.setSize(MAXW,MAXH,false);", "renderer.setSize(4,4,false);")
# three r162+ folded multiple render targets into WebGLRenderTarget
swap(
    "function gbuf(W,H){const k=W+'x'+H;if(!gbufs[k]){const rt=new THREE.WebGLMultipleRenderTargets(W,H,2,{minFilter:THREE.NearestFilter,magFilter:THREE.NearestFilter});gbufs[k]=rt;}return gbufs[k];}",
    "function gbuf(W,H){const k=W+'x'+H;if(!gbufs[k]){for(const o in gbufs){gbufs[o].dispose();delete gbufs[o];}"
    "gbufs[k]=new THREE.WebGLRenderTarget(W,H,{count:2,minFilter:THREE.NearestFilter,magFilter:THREE.NearestFilter});}return gbufs[k];}",
)
swap("u.tA.value=gb.texture[0];u.tB.value=gb.texture[1];", "u.tA.value=gb.textures[0];u.tB.value=gb.textures[1];")
swap("  o.ctx.drawImage(renderer.domElement,0,MAXH-H,W,H,0,0,o.ctx.canvas.width,o.ctx.canvas.height);\n", "")
# The voice starts with the audio, so the mouth does not wait
swap("tl=ts-.28", "tl=ts-LEAD")
swap("mouthAt(this.line,ts-1.35)", "mouthAt(this.line,ts-(this.sayCasi?1.35:99))")

# A switchable "raised" light, off by default. With three flat tints a nose shows only through its
# shadow side; the studies' key light (≈30° up, ≈32° aside) leaves almost every facet of it in the
# light tint, and the shadow bias (≈0.1–0.3 units) is as deep as the nose, so it casts nothing. The
# raised key (≈45° up and aside) with normal-offset shadow lookups and a small bias shows the bridge's
# shadow plane and the shadow under the tip. `Habla.setLight('raised'|'original')`.
swap("uShadowOn:{value:1}", "uShadowOn:{value:1},uRelit:{value:0}")
swap("uniform mat4 uShadowMat;", "uniform mat4 uShadowMat; uniform float uRelit;")
swap("vSh=uShadowMat*w;", "vSh=uShadowMat*(w+vec4(vN*(.022*uRelit),0.));")
swap("uniform sampler2D uShadowMap; uniform float uShadowOn;", "uniform sampler2D uShadowMap; uniform float uShadowOn,uRelit;")
swap(
    "float bias=.0035+.010*(1.-max(dot(N,uLight),0.));",
    "float bias=mix(.0035+.010*(1.-max(dot(N,uLight),0.)),.0004+.0008*(1.-max(dot(N,uLight),0.)),uRelit);",
)
swap("const L=new THREE.Vector3(...Ld.dir)", "const L=new THREE.Vector3(...(o.ldir||(RAISED?[Math.sign(Ld.dir[0])*.50,.69,.52]:Ld.dir)))")
engine = "let RAISED=false;\n" + engine

# Two characters in one picture (a conversation to listen to): `render` also takes `ch2`, a guest standing
# in the host's set, and `ldir`, a light that suits them both. What a study works out per character
# from the camera (the Sculpt nose, the Ink lines) is worked out for each of the two.
swap(
    "for(const k in CH){CH[k].root.visible=CH[k]===o.ch;SETS[k].visible=!!o.set&&CH[k]===o.ch;}",
    "for(const k in CH){CH[k].root.visible=CH[k]===o.ch||CH[k]===o.ch2;SETS[k].visible=!!o.set&&CH[k]===o.ch&&!o.dset;}for(const k in DUOSETS)if(DUOSETS[k])DUOSETS[k].visible=DUOSETS[k]===o.dset;",
)
NOSE = (
    "{const hd=o.ch.head;o.ch.root.updateMatrixWorld(true);hd.getWorldQuaternion(_q).invert();hd.getWorldPosition(_v);",
    "const T=G.uTurn.value=ss(.14,.55,Math.abs(ang));o.ch.headMesh.material.uniforms.uNM.value.setFromMatrix4(o.ch.headMesh.matrixWorld);",
    "for(const w of o.ch.wings){",
)
if NOSE[0] in engine:
    swap(NOSE[0], "for(const c of(o.ch2?[o.ch2,o.ch]:[o.ch])){const hd=c.head;c.root.updateMatrixWorld(true);hd.getWorldQuaternion(_q).invert();hd.getWorldPosition(_v);")
    swap(NOSE[1], "const T=G.uTurn.value=ss(.14,.55,Math.abs(ang));c.headMesh.material.uniforms.uNM.value.setFromMatrix4(c.headMesh.matrixWorld);")
    swap(NOSE[2], "for(const w of c.wings){")
# Each eye can be turned on its own (P.verg, outwards): in a two-shot the pair is balanced for the camera
swap("+e.side*.03,0);", "+e.side*(.03+(P.verg||0)),0);")
if "o.ch.ink(cam);" in engine:
    swap("o.ch.ink(cam);", "o.ch.ink(cam);if(o.ch2)o.ch2.ink(cam);")
# The raised light is also a warm one: the skin ramp moves warmer and a little deeper, so the lit
# side prints as skin rather than bare paper. Skin materials are found by their study ramp.
WARM = """
const WARM_SKIN={marta:{base:[.17,0,0],mid:[.33,.04,0],shade:[.45,.22,0]},
  julio:{base:[.21,.01,0],mid:[.37,.06,0],shade:[.49,.25,0]},
  carmen:{base:[.24,.03,0],mid:[.40,.12,0],shade:[.52,.32,0]}};
let skinMats=null;
function warmSkin(on){
  if(!skinMats){skinMats=[];
    const eq=(v,a)=>Math.abs(v.x-a[0])+Math.abs(v.y-a[1])+Math.abs(v.z-a[2])<1e-4;
    for(const k in CH){const s=CH[k].C.skin;
      CH[k].root.traverse(o=>{const ms=Array.isArray(o.material)?o.material:[o.material];
        for(const m of ms){const u=m&&m.uniforms;if(u&&u.uBase&&u.uMid&&u.uShade&&eq(u.uBase.value,s.base)&&eq(u.uMid.value,s.mid)&&eq(u.uShade.value,s.shade)&&!skinMats.some(x=>x.u===u))skinMats.push({u,s,w:WARM_SKIN[k]||s});}});}}
  for(const m of skinMats){const r=on?m.w:m.s;m.u.uBase.value.set(...r.base);m.u.uMid.value.set(...r.mid);m.u.uShade.value.set(...r.shade);}
}
"""

HEAD = """<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>Habla stage</title>
<!-- Generated by HablaApp/tools/build_stage.py from mockups/papel-characters/tinta3d-v2. Do not edit by hand. -->
<style>
@font-face{font-family:'Fraunces';font-style:italic;font-weight:100 900;src:url('Fraunces-Italic.ttf')}
@font-face{font-family:'IBM Plex Mono';font-weight:500;src:url('IBMPlexMono-Medium.ttf')}
html,body{margin:0;height:100%;background:#F2EADA;overflow:hidden;-webkit-user-select:none;user-select:none}
canvas{position:fixed;inset:0;width:100%;height:100%;display:block}
</style>
</head>
<body>
<canvas id="cv"></canvas>
<script type="module">
import * as THREE from './three.module.js';
const tell=(m)=>{try{window.webkit.messageHandlers.habla.postMessage(m);}catch(e){}};
window.addEventListener('error',e=>tell({error:String(e.message||e)}));
window.addEventListener('unhandledrejection',e=>tell({error:String(e.reason&&e.reason.stack||e.reason)}));
const LEAD=.05;
"""

TAIL = """
/* ───────────────────────── app stage ───────────────────────── */
let cur=CH[Q.get('char')]?Q.get('char'):'marta';
let active=true,dirty=true,W=4,H=4;
const RATE=(typeof STAGE_RATE!=='undefined'&&STAGE_RATE)||{pose:12,draw:24};
const cv=document.getElementById('cv');
function resize(){
  const cw=Math.max(1,window.innerWidth),ch=Math.max(1,window.innerHeight);
  let s=Math.min(window.devicePixelRatio||1,2);
  const cap=1.7e6;if(cw*ch*s*s>cap)s=Math.sqrt(cap/(cw*ch));
  const w=Math.max(4,Math.round(cw*s)),h=Math.max(4,Math.round(ch*s));
  if(w===W&&h===H)return;
  W=w;H=h;SS=s;renderer.setSize(W,H,false);dirty=true;
}
window.addEventListener('resize',resize);
// Portrait plates frame the bust; wide plates pull back a little so the set breathes
function camFor(t){
  if(Q.get('zoom'))return [0,-.15,parseFloat(Q.get('zoom')),0,0];
  const a=W/H,h=a>1.25?4.5:a>.9?4.7:5.0,ty=a>1.25?-.52:-.60;
  return [0,ty,h,.05*Math.sin(t*.23),.01*Math.sin(t*.17)];
}
/* ───── two in one scene ─────
   A conversation the learner listens to is played by two of the cast in the host's set: the host on the
   left, the guest on the right and a little nearer, out of their work clothes, each turned to the other
   but open to the viewer the way a two-shot is drawn. `cur` is whoever is speaking, so a line's mouth
   (prepareSpeech … startSpeech) goes to them; the other one listens. */
let duo=null;
const DUO={x:1.30,z:.22,yaw:.42,look:.26,eyes:.03,verg:0,light:[-.16,.66,.74]};
if(Q.get('dv'))Q.get('dv').split(',').forEach(kv=>{const[k,v]=kv.split(':');DUO[k]=parseFloat(v);});   // ?dv=look:.2,eyes:.1 to try values
const other=k=>k===duo.a?duo.b:duo.a;
// Aprons and the bow tie are what make the cast staff: a guest leaves them off
function dress(k,on){
  const c=CH[k];
  if(!c.work){c.work=[];for(const o of c.root.children[0].children){const u=o.material&&o.material.uniforms,id=u&&u.uId&&u.uId.value;
    if(id===ID.apron||id===ID.ring)c.work.push(o);}}
  for(const o of c.work)o.visible=on;
}
function place(){
  for(const k in CH){CH[k].root.position.set(0,0,0);CH[k].root.rotation.y=0;}
  if(!duo)return;
  CH[duo.a].root.position.set(-DUO.x,0,-DUO.z);CH[duo.b].root.position.set(DUO.x,0,DUO.z);CH[duo.b].root.rotation.y=-DUO.yaw;
}
/* Each looks at the other with the head and shoulders; the eyes stay close to straight ahead. An eye sits
   deep in its socket, so at this angle a sideways glance slides the near iris into its corner while the far
   one, half hidden, seems not to move: the pair stops agreeing. The acting's own glances are held small
   for the same reason. */
function duoPose(k){
  const P=ACT[k].pose(),s=k===duo.a?1:-1;
  const own=Math.max(-.06,Math.min(.06,P.gx*.9-(P.yaw+P.tYaw)*.85));
  P.yaw+=s*DUO.look;P.gx=((P.yaw+P.tYaw)*.85+s*DUO.eyes+own)/.9;P.verg=DUO.verg;
  return P;
}
/* A set composed for two. The cast's own sets are built around one figure in the middle; with two, the
   middle is the gap between them, so the café is laid out again around that: the arched window and the
   street behind the gap with one lamp hung in it, a tiled wall behind each head, shelves that run off
   behind them to either side, and the counter laid for both. A host without one keeps their own set. */
const DUOSETS={};
function duoSet(k){
  if(k in DUOSETS)return DUOSETS[k];
  const make={marta:buildCafeDuo}[k];
  if(make){DUOSETS[k]=make();DUOSETS[k].visible=false;scene.add(DUOSETS[k]);}else DUOSETS[k]=undefined;
  return DUOSETS[k];
}
function buildCafeDuo(){
  const g=new THREE.Group(),WX=1.5,SILL=-.9,SPR=1.0;
  /* 3 · beyond the window: the street */
  g.add(Sp(1,ink(3,.85,0,{flat:1}),1.35,1.9,-13,{scale:[.95,.95,.02]}));
  g.add(B(2.3,3.4,.6,ink(3,0,.62),-.35,-.45,-11.2),B(2.5,.3,.7,ink(3,.8,0),-.35,1.38,-11.2));
  g.add(B(2.4,2.5,.6,ink(3,0,.42),2.2,-1.0,-11.4),B(2.6,.26,.7,ink(3,.6,0),2.2,.36,-11.4));
  g.add(B(2.2,2.9,.6,ink(3,0,.5),-2.75,-.8,-11.4),B(2.4,.26,.7,ink(3,.6,0),-2.75,.76,-11.4));
  for(const [x,y] of [[-.9,.6],[.2,.6],[-.9,-.25],[.2,-.25]])g.add(B(.42,.55,.1,bg(3,{base:[0,0,0],flat:1}),x,y,-10.85));
  g.add(Sp(.75,ink(3,0,1.25),1.25,-.35,-8.6),Cy(.07,.07,1.6,ink(3,0,1.25),1.25,-1.6,-8.6));
  /* 3 · the back wall (paper) with the window in the middle, tiled to either side and under the sill */
  {const s=new THREE.Shape();s.moveTo(-14,-7);s.lineTo(14,-7);s.lineTo(14,7);s.lineTo(-14,7);s.lineTo(-14,-7);
   const h=new THREE.Path();h.moveTo(-WX,SILL);h.lineTo(WX,SILL);h.lineTo(WX,SPR);h.absarc(0,SPR,WX,0,PI,false);h.lineTo(-WX,SILL);s.holes.push(h);
   g.add(M(new THREE.ShapeGeometry(s,36),bg(3,{base:[0,0,0],flat:1,recv:false}),{pos:[0,0,-4.5],cast:false}));}
  {const s=new THREE.Shape(),E=WX+.38,T=1.5,r=.75;s.moveTo(-9,-1.7);s.lineTo(9,-1.7);s.lineTo(9,T);s.lineTo(E+r,T);s.absarc(E+r,T-r,r,PI/2,PI,false);
   s.lineTo(E,SILL-.12);s.lineTo(-E,SILL-.12);s.lineTo(-E,T-r);s.absarc(-E-r,T-r,r,0,PI/2,false);s.lineTo(-9,T);s.lineTo(-9,-1.7);
   g.add(M(new THREE.ShapeGeometry(s,24),bg(3,{base:[0,.25,0],flat:1,recv:false}),{pos:[0,0,-4.45],cast:false}));}
  const fr=ink(2,0,1.3);
  g.add(B(WX*2+.3,.08,.3,fr,0,SILL-.04,-4.38),B(.07,SPR-SILL,.12,fr,-WX,(SPR+SILL)/2,-4.42),B(.07,SPR-SILL,.12,fr,WX,(SPR+SILL)/2,-4.42));
  g.add(B(.045,SPR+WX-SILL,.06,fr,0,(SPR+WX+SILL)/2,-4.44),B(WX*2,.045,.06,fr,0,SPR,-4.44),B(WX*2,.045,.06,fr,0,.05,-4.44));
  g.add(M(new THREE.TorusGeometry(WX,.04,6,36,PI),fr,{pos:[0,SPR,-4.42],cast:false}));
  /* 1 · shelves running off behind each of them, and the one lamp between */
  const wood=()=>ink(1,0,0),Z=-2.6;
  for(const y of[.12,1.02])g.add(B(3.2,.06,.55,wood(),-3.15,y,Z),B(3.2,.06,.55,wood(),3.35,y,Z));
  g.add(bottle(ink(1,0,.9),-3.5,.15,Z),bottle(ink(1,.9,0),-3.2,.15,Z,.9),bottle(ink(1,0,0),-2.92,.15,Z,1.05),cup(ink(1,.9,0),-4.1,.15,Z,.95));
  g.add(Cy(.15,.15,.36,ink(1,0,.9),-3.45,1.23,Z),Cy(.13,.13,.26,ink(1,.9,0),-3.05,1.18,Z),cup(ink(1,0,.9),-4.0,1.05,Z,.95));
  g.add(cup(ink(1,0,0),2.95,.15,Z,.95,-1),cup(ink(1,.9,0),3.4,.15,Z,.95,-1),Cy(.16,.16,.5,ink(1,0,.9),3.95,.4,Z));
  g.add(Cy(.14,.14,.3,ink(1,.9,0),3.0,1.2,Z),bottle(ink(1,0,.9),3.38,1.05,Z),bottle(ink(1,0,0),3.68,1.05,Z,.9));
  g.add(pendant(1,-.05,1.56,-1.2,.85));
  /* 0 · the counter between us and them, laid for both: her coffee, a pastry, the sugar */
  g.add(B(14,.6,1.3,ink(0,0,0),0,-3.05,1.15));
  g.add(cup(ink(0,0,0),1.02,-2.75,1.15,1.35,1,true),Cy(.33,.26,.035,ink(0,1,0),1.02,-2.75,1.15));
  g.add(Cy(.3,.24,.03,ink(0,0,0),-.3,-2.75,1.2),Sp(.17,ink(0,1,0),-.3,-2.66,1.2,{scale:[1.35,.55,.95]}));
  g.add(Cy(.17,.17,.44,ink(0,0,.9),-1.9,-2.53,1.05),Cy(.18,.18,.04,ink(0,0,0),-1.9,-2.29,1.05));
  return g;
}
function endDuo(){
  if(!duo)return;
  const host=duo.a;dress(duo.b,true);ACT[duo.b].setState('idle');
  duo=null;place();CUE=ARM=null;cur=host;ACT[cur].cue=null;ACT[cur].setState('idle');CH[cur].update(ACT[cur].pose());dirty=true;
}
function duoCam(t){
  const a=W/H,h=Math.max(4.9,5.05/a);
  return [0,a>1.15?-.70:-.60,h,.04*Math.sin(t*.23),.01*Math.sin(t*.17)];
}
function draw(t){
  if(duo){place();render({W,H,ch:CH[duo.a],ch2:CH[duo.b],set:true,dset:duoSet(duo.a),cam:duoCam(t),rootYaw:DUO.yaw,ldir:DUO.light});}
  else render({W,H,ch:CH[cur],set:true,cam:camFor(t)});
}
/* Fit a line's mouth to its voice. `seconds`: how long the voice lasts, first sound to last. `runs`: where
   the voice actually sounds in that time, as [from,to] stretches (s) with the recording's pauses between
   them; without them (the system voice) the text's own timing is stretched evenly. The pause phonemize
   leaves after the last word is no part of the voice, so it is dropped rather than fitted. */
function fit(text,seconds,runs){
  const L=phonemize(text);let S=L.segs;
  if(S.length>1&&S[S.length-1].v==='rest')L.dur=S.pop().t0;
  if(!(seconds>.2&&isFinite(seconds)&&L.dur>0))return L;
  const R=(Array.isArray(runs)?runs:[]).filter(r=>r&&isFinite(r[0])&&isFinite(r[1])&&r[1]>r[0]);
  let K=[[0,0],[L.dur,L.dur*Math.max(.45,Math.min(2.5,seconds/L.dur))]];   // knots: text time → voice time
  const rests=S.filter(s=>s.v==='rest');
  if(R.length&&(rests.length+1)*R.length<=4000){
    // Pair the text's pauses with the voice's: the pairing that leaves each stretch of speech closest to its
    // length in the voice. A comma the voice runs through is taken out; a gap in the voice with no pause in
    // the text (a long stop, a hesitation) is talked through.
    const P=[];let a=0;for(const s of rests){P.push([a,s.t0]);a=s.t1;}P.push([a,L.dur]);
    const n=P.length,m=R.length,sp=[0];for(const p of P)sp.push(sp[sp.length-1]+p[1]-p[0]);
    const k=R.reduce((x,r)=>x+r[1]-r[0],0)/sp[n],F=[],B=[];
    for(let i=0;i<=n;i++){F.push(new Array(m+1).fill(Infinity));B.push(new Array(m+1).fill(null));}
    F[0][0]=0;
    if(sp[n]>0)for(let i=1;i<=n;i++)for(let j=1;j<=m;j++)for(let p=0;p<i;p++)for(let q=0;q<j;q++){
      if(F[p][q]===Infinity)continue;
      const c=F[p][q]+Math.abs(k*(sp[i]-sp[p])-(R[j-1][1]-R[q][0]))+.06*(i-p-1);
      if(c<F[i][j]){F[i][j]=c;B[i][j]=[p,q];}}
    if(isFinite(F[n][m])){
    const cut=[];for(let i=n,j=m;i>0;){const b=B[i][j];if(b[0]>0)cut.unshift([b[0],b[1]]);i=b[0];j=b[1];}
    // take out the pauses the voice doesn't make, closing the timeline up over them
    const keep=new Set(cut.map(c=>rests[c[0]-1])),gone=rests.filter(s=>!keep.has(s));
    const back=t=>{let d=0;for(const g of gone)if(g.t1<=t+1e-9)d+=g.t1-g.t0;return t-d;};
    S=L.segs=S.filter(s=>!gone.includes(s));
    for(const s of S){const d=s.t1-s.t0;s.t0=back(s.t0);s.t1=s.t0+d;}
    for(const w of L.words)w.t0=back(w.t0);
    L.dur=back(L.dur);
    K=[[0,R[0][0]]];
    for(const c of cut){const s=rests[c[0]-1];K.push([s.t0,R[c[1]-1][1]],[s.t1,R[c[1]][0]]);}
    K.push([L.dur,R[m-1][1]]);
    const o=K[0][1];for(const x of K)x[1]-=o;
    }
  }
  const map=t=>{let i=1;while(i<K.length-1&&t>K[i][0])i++;const A=K[i-1],Z=K[i],d=Z[0]-A[0];
    return d>0?A[1]+(Z[1]-A[1])*Math.min(1,Math.max(0,(t-A[0])/d)):t<=A[0]?A[1]:Z[1];};
  for(const s of S){s.t0=map(s.t0);s.t1=map(s.t1);}
  for(const w of L.words)w.t0=map(w.t0);
  L.dur=map(L.dur);L.stress=S.filter(s=>s.st).map(s=>(s.t0+s.t1)/2);
  return L;
}
/* Lip-sync that starts with the voice. The app builds the mouth's timeline (prepareSpeech) while it readies
   the sound, starts the sound only once both are ready, then says when its first sound will be heard on
   this page's clock (startSpeech). From then on the talk timeline keeps to that clock rather than to frame
   steps, so late, dropped or throttled frames can't pull the mouth off the voice. SEEN: how long a pose
   takes to reach the eye (held on twos, then a frame to the screen); the talk timeline itself runs LEAD behind
   the state's clock, so a cue is set that much earlier too. PREROLL: the talk state begins this long before
   the first sound, so breath, brows and lips can lead it. */
const SEEN=.5/RATE.pose+1/60,PREROLL=.23;
let CUE=null,ARM=null;
const clock=()=>performance.now()/1000;
// which of the line's words (split as phonemize splits them) the UTF-16 offset `loc` falls in
function wordAt(text,loc){
  const b=text.slice(0,Math.max(0,loc)),t=b.trim(),n=t?t.split(/\\s+/).length:0;
  return !b||/\\s$/.test(b)?n:Math.max(0,n-1);
}
function arm(now){
  if(!ARM)return;
  if(ARM.char!==cur||now>ARM.at+ARM.L.dur+1){ARM=null;return;}
  if(now<ARM.at-PREROLL)return;
  const A=ACT[cur];A.sayCasi=false;A.setState('talk',ARM.L);A.cue=ARM;A.ts=now-ARM.at;ARM=null;dirty=true;
}
window.Habla={
  ready:false,
  setChar(k){endDuo();if(CH[k]&&k!==cur){cur=k;ACT[cur].setState('idle');dirty=true;}},
  /* Put `host` and `guest` in the host's set together (see "two in one scene"); the host speaks first. */
  setDuo(host,guest){
    if(!CH[host]||!CH[guest]||host===guest){endDuo();return false;}
    if(duo&&duo.a===host&&duo.b===guest)return true;
    endDuo();CUE=ARM=null;duo={a:host,b:guest};cur=host;dress(guest,false);
    for(const k of[host,guest]){ACT[k].cue=null;ACT[k].setState('idle');CH[k].update(duoPose(k));}
    place();dirty=true;return true;},
  /* Back to one character: the host, as they were. */
  endDuo,
  /* Whose turn it is to speak: the other one listens. No key: nobody is speaking, both are at rest. */
  turn(k){
    if(!duo)return;
    if(k!==duo.a&&k!==duo.b){for(const x of[duo.a,duo.b])if(ACT[x].state==='listen')ACT[x].setState('idle');return;}
    const o=other(k);cur=k;
    if(ACT[o].state!=='listen'){ACT[o].sayCasi=false;ACT[o].cue=null;ACT[o].setState('listen');}
    if(ACT[k].state==='listen')ACT[k].setState('idle');
    dirty=true;},
  /* idle | listen | think | right | missed */
  setState(s){const A=ACT[cur];if(A.state===s&&s!=='right'&&s!=='missed')return;A.sayCasi=false;A.setState(s);},
  /* Lip-sync `text` over `seconds` of audio that starts now (previews; the app's lines use prepareSpeech). */
  speak(text,seconds){CUE=ARM=null;const A=ACT[cur];A.cue=null;A.setState('talk',fit(text,seconds));},
  /* Build the mouth for cue `id`: `text` over `seconds` of voice, which sounds in the stretches `runs`
     ([[from,to],…] in s from its first sound; see fit). Nothing moves until startSpeech.
     Returns this page's clock (s), read once the timeline is built, so the app can map its clock onto it. */
  prepareSpeech(id,text,seconds,runs){const L=fit(text,seconds,runs);if(L.segs.length)mouthAt(L,L.segs[0].t0+.01);
    CUE={id,char:cur,L};return clock();},
  /* Start cue `id`: its first sound is heard at `at` on this page's clock. False if that cue isn't held. */
  startSpeech(id,at){const c=CUE;CUE=null;if(!c||c.id!==id||c.char!==cur||!isFinite(at))return false;
    ARM={...c,at:at-SEEN-LEAD};arm(clock());return true;},
  /* The voice is heard reaching the word at UTF-16 offset `loc` of cue `id` at `at`: pin the mouth to it
     (the system voice's length is only a guess). */
  speechAt(id,loc,at){const A=ACT[cur],c=ARM&&ARM.id===id?ARM:A.cue&&A.cue.id===id&&A.line===A.cue.L?A.cue:null;
    if(!c||!isFinite(at))return;const w=c.L.words[wordAt(c.L.text||'',loc)];if(w)c.at=at-SEEN-LEAD-w.t0;},
  /* Stop cue `id` (held, about to start or talking), or whatever is being said when no id is given. */
  stopSpeech(id){const any=id===undefined||id===null;
    if(CUE&&(any||CUE.id===id))CUE=null;if(ARM&&(any||ARM.id===id))ARM=null;
    const A=ACT[cur];if(A.state==='talk'&&(any||(A.cue&&A.cue.id===id&&A.line===A.cue.L)))A.setState('idle');},
  setActive(on){active=!!on;if(active)dirty=true;},
  /* original | raised */
  setLight(k){RAISED=k==='raised';G.uRelit.value=RAISED?1:0;warmSkin(RAISED);
    if(G.uBridge)G.uBridge.value=RAISED?1:0;if(typeof NOSE_FLAT!=='undefined'){NOSE_FLAT=RAISED?0:1;}
    dirty=true;},
};
function start(){
  if(Q.get('light'))window.Habla.setLight(Q.get('light'));
  signTex.userData.redraw();menuTex.userData.redraw();resize();
  // ?duo=host,guest[&talk=key] shows the two-shot in a browser, for checking it without the app
  if(Q.get('duo')){const d=Q.get('duo').split(',');if(window.Habla.setDuo(d[0],d[1])&&Q.get('talk'))window.Habla.turn(Q.get('talk'));}
  if(FROZEN){
    const st=Q.get('state')||'idle';
    if(st==='talk')ACT[cur].setState('talk',fit(Q.get('text')||DEFS[cur].lines[0][0],0));else ACT[cur].setState(st);
    for(const k of duo?[duo.a,duo.b]:[cur]){ACT[k].step(Math.max(.001,T0));CH[k].update(duo?duoPose(k):ACT[k].pose());}
    const still=()=>{resize();draw(T0);requestAnimationFrame(still);};still();
    document.title+=' ✓';return;
  }
  if(duo&&Q.get('demo')){let n=0;const go=()=>{const k=n++%2?duo.b:duo.a;window.Habla.turn(k);window.Habla.speak(DEFS[k].lines[n%3][0],0);};go();setInterval(go,3200);}
  let last=performance.now()/1000,pose=-1,drawn=-1;
  const loop=()=>{
    requestAnimationFrame(loop);
    const now=performance.now()/1000,dt=Math.min(.1,now-last);last=now;
    if(!active)return;
    arm(now);
    const A=ACT[cur];
    if(A.state==='talk'&&A.cue&&A.line===A.cue.L)A.ts=now-A.cue.at-dt;   // the mouth keeps to the voice's clock
    A.step(dt);
    if(duo)ACT[other(cur)].step(dt);
    const p=Math.floor(now*RATE.pose);
    if(p!==pose){pose=p;regSeed=Math.floor(now*4);
      if(duo){CH[duo.a].update(duoPose(duo.a));CH[duo.b].update(duoPose(duo.b));}else CH[cur].update(A.pose());dirty=true;}
    const d=Math.floor(now*RATE.draw);
    if(d!==drawn||dirty){drawn=d;dirty=false;draw(now);}
  };
  requestAnimationFrame(loop);
  window.Habla.ready=true;tell({ready:true});
}
(document.fonts&&document.fonts.ready?Promise.race([document.fonts.load('italic 500 92px Fraunces').catch(()=>{}),new Promise(r=>setTimeout(r,1500))]):Promise.resolve()).then(start);
</script>
</body>
</html>
"""

OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(HEAD + engine + "\n" + WARM + TAIL, encoding="utf-8")
print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB)")

class YouTubeChannelMonitor{
  constructor(){
    this.cfg={FOLDER:'Vid',CHK_INT:15,RETRIES:2,TIMEOUT:3e4,CONC:3,HTML_DELAY:1000,NOTIF_TO:5e3,CACHE:100,BASE_BACKOFF:9e5,MAX_BACKOFF:36e5};
    this.st={actReq:0,lastReq:0,stats:{tot:0,ok:0,fail:0},init:false};
    this._chkPromise=null;
    this._htmlQueue=Promise.resolve();
    this._lastHtmlAt=0;
    this._manualProbeUsed=false;
    this._probePromise=null;
    this._listenersBound=false;
    this.init();
  }
  async init(){
    try{
      this.setupListen();
      const{checkInterval:ci=this.cfg.CHK_INT,bookmarkFolder=this.cfg.FOLDER}=await this.gSync(['checkInterval','bookmarkFolder']);
      this.cfg.FOLDER=bookmarkFolder||'Vid';
      const existing=await chrome.alarms.get('checkChannels');
      if(!existing||existing.periodInMinutes!==ci){
        await chrome.alarms.clear('checkChannels');
        await chrome.alarms.create('checkChannels',{periodInMinutes:ci});
      }
      const{lastCheck=0,rlEngineVer=0}=await this.gLoc(['lastCheck','rlEngineVer']);
      let forceInitial=false;
      if(rlEngineVer<4){
        await this.sLoc({rlEngineVer:4,rlBackoff:0,rateLimitedUntil:0,lastRateLimitReason:'',lastError:''});
        forceInitial=true;
      }
      if(forceInitial||!lastCheck||(Date.now()-lastCheck>=ci*6e4)){
        setTimeout(()=>this.chkAll(false),2e3);
      }
      this.st.init=true;
      await this.badge('','#22c55e');
    }catch(e){await this.badge('!','#ef4444');await this.sLoc({lastError:e.message,lastErrorTime:Date.now()});}
  }
  setupListen(){
    if(this._listenersBound)return;
    this._listenersBound=true;
    chrome.alarms.onAlarm.addListener(a=>a.name==='checkChannels'&&this.chkAll(false));
    chrome.storage.onChanged.addListener(async(c,a)=>{
      if(a==='sync'){
        if(c.bookmarkFolder){
          this.cfg.FOLDER=c.bookmarkFolder.newValue||'Vid';
          this.chkAll(false);
        }
        if(c.checkInterval){
          const v=c.checkInterval.newValue;
          if(typeof v==='number'&&v>0){await chrome.alarms.clear('checkChannels');await chrome.alarms.create('checkChannels',{periodInMinutes:v});}
        }
      }
    });
    chrome.commands.onCommand.addListener(async(cmd)=>{
      if(cmd==='check-now')this.chkAll(true);
      else if(cmd==='toggle-hide-watched'){
        const{hideWatched:hw=false}=await this.gSync(['hideWatched']);
        const nv=!hw;
        await this.sSync({hideWatched:nv});
        try{chrome.runtime.sendMessage({type:'announce',message:`Hide watched: ${nv?'On':'Off'}`});}catch{}
      }
    });
    chrome.runtime.onStartup.addListener(()=>this.updStat());
  }
  gLoc(k){return new Promise(r=>chrome.storage.local.get(k,res=>r(res)));}
  sLoc(d){return new Promise(r=>chrome.storage.local.set(d,()=>r()));}
  gSync(k){return new Promise(r=>chrome.storage.sync.get(k,res=>r(res)));}
  sSync(d){return new Promise(r=>chrome.storage.sync.set(d,()=>r()));}
  async findVid(){
    const folder=this.cfg.FOLDER||'Vid';
    return new Promise(r=>chrome.bookmarks.search({title:folder},res=>r(res.find(i=>!i.url))));
  }
  async getBmFolders(){
    return new Promise(r=>{
      chrome.bookmarks.getTree(tree=>{
        const list=[];
        const walk=n=>{
          if(!n.url&&n.title)list.push({id:n.id,title:n.title});
          if(n.children)n.children.forEach(walk);
        };
        tree.forEach(walk);
        r(list);
      });
    });
  }
  async getChBm(){
    try{
      const f=await this.findVid();
      if(!f)return[];
      return new Promise(r=>chrome.bookmarks.getChildren(f.id,ch=>r(ch.filter(b=>b.url&&b.url.includes('youtube.com')&&(b.url.includes('/videos')||b.url.includes('/channel/')||b.url.includes('/@'))))));
    }catch{return[];}
  }
  extractHandle(url){
    try{
      const m=new URL(url).pathname.match(/\/@([^/?#]+)/);
      return m?decodeURIComponent(m[1]).toLowerCase():null;
    }catch{
      const m=String(url||'').match(/\/@([^/?#]+)/);
      return m?m[1].toLowerCase():null;
    }
  }
  extractChannelIdFromUrl(url){
    const m=String(url||'').match(/\/channel\/(UC[a-zA-Z0-9_-]+)/);
    return m?m[1]:null;
  }
  extractChannelIdFromHtml(html){
    if(!html)return null;
    for(const re of[
      /<meta\s+itemprop=["']channelId["']\s+content=["'](UC[a-zA-Z0-9_-]+)["']/i,
      /<link\s+rel=["']canonical["']\s+href=["']https?:\/\/www\.youtube\.com\/channel\/(UC[a-zA-Z0-9_-]+)["']/i,
      /"externalId"\s*:\s*"(UC[a-zA-Z0-9_-]+)"/
    ]){
      const m=html.match(re);
      if(m)return m[1];
    }
    return null;
  }
  async resolveCachedChannelId(url){
    const direct=this.extractChannelIdFromUrl(url);
    if(direct)return direct;
    const urlKey=`chId_${this.hash(url)}`;
    const handle=this.extractHandle(url);
    const handleKey=handle?`chId_handle_${handle}`:null;
    const keys=handleKey?[urlKey,handleKey]:[urlKey];
    const cached=await this.gLoc(keys);
    return cached[urlKey]||(handleKey?cached[handleKey]:null)||null;
  }
  async cacheChannelId(url,channelId,handle=null){
    if(!channelId||!channelId.startsWith('UC'))return;
    const data={};
    if(url)data[`chId_${this.hash(url)}`]=channelId;
    const h=handle?String(handle).replace(/^@/,'').toLowerCase():(url?this.extractHandle(url):null);
    if(h)data[`chId_handle_${h}`]=channelId;
    if(Object.keys(data).length)await this.sLoc(data).catch(()=>{});
  }
  async registerChannelId(msg){
    try{
      const{channelId,handle,channelUrl}=msg||{};
      if(!channelId||!/^UC[a-zA-Z0-9_-]{10,}$/.test(channelId))return{success:false,error:'Invalid channelId'};
      await this.cacheChannelId(channelUrl,channelId,handle);
      const h=handle?String(handle).replace(/^@/,'').toLowerCase():(channelUrl?this.extractHandle(channelUrl):null);
      if(h){
        const bms=await this.getChBm();
        const extra={};
        const toRefresh=[];
        for(const b of bms){
          if(this.extractHandle(b.url)===h){
            extra[`chId_${this.hash(b.url)}`]=channelId;
            toRefresh.push(b);
          }
        }
        if(Object.keys(extra).length)await this.sLoc(extra).catch(()=>{});
        if(toRefresh.length){
          const tf=await this.getTF();
          const fts=await this.getTFTS(tf);
          const wv=await this.getWV();
          const d=await this.gLoc(['channelResults']);
          const lst=Array.isArray(d.channelResults)?[...d.channelResults]:[];
          for(const bm of toRefresh){
            try{
              const res=await this.procCh(bm,fts,wv,false);
              const idx=lst.findIndex(c=>c.channelUrl===bm.url);
              if(idx>=0)lst[idx]=res;else lst.unshift(res);
            }catch{}
          }
          await this.stChRes(lst,tf);
          await this.clearBackoff();
        }
      }
      return{success:true};
    }catch(e){return{success:false,error:e.message};}
  }
  async getBackoffState(){
    const{rlBackoff=0,rateLimitedUntil=0,lastRateLimitReason=''}=await this.gLoc(['rlBackoff','rateLimitedUntil','lastRateLimitReason']);
    return{rlBackoff,rateLimitedUntil,lastRateLimitReason};
  }
  async tripBackoff(reason){
    const{rlBackoff=0,rateLimitedUntil=0}=await this.gLoc(['rlBackoff','rateLimitedUntil']);
    // Do not escalate backoff step when a manual probe fails during an existing cooldown
    const step=Date.now()<rateLimitedUntil?Math.max(1,rlBackoff):Math.min(rlBackoff+1,3);
    const jitter=0.9+Math.random()*0.2;
    const delay=Math.min(this.cfg.MAX_BACKOFF,Math.round(this.cfg.BASE_BACKOFF*(2**(step-1))*jitter));
    const until=Math.max(rateLimitedUntil,Date.now()+delay);
    await this.sLoc({rlBackoff:step,rateLimitedUntil:until,lastRateLimitReason:reason}).catch(()=>{});
    return until;
  }
  async clearBackoff(){
    await this.sLoc({rlBackoff:0,rateLimitedUntil:0,lastRateLimitReason:''}).catch(()=>{});
  }
  runSerializedHtml(fn){
    const run=async()=>{
      const wait=this._lastHtmlAt+this.cfg.HTML_DELAY-Date.now();
      if(wait>0){
        const jitter=Math.floor(Math.random()*250);
        await new Promise(r=>setTimeout(r,wait+jitter));
      }
      try{return await fn();}
      finally{this._lastHtmlAt=Date.now();}
    };
    const next=this._htmlQueue.then(run,run);
    this._htmlQueue=next.catch(()=>{});
    return next;
  }
  isBlockedResponse(res){
    if(res.type==='opaqueredirect')return true;
    if(res.redirected){
      try{
        const finalUrl=new URL(res.url);
        if(finalUrl.hostname!=='www.youtube.com'||finalUrl.pathname.includes('/sorry')||finalUrl.hostname.includes('consent.'))return true;
      }catch{return true;}
    }
    return res.status===429||res.status===403||res.status===503;
  }
  isAntiBotHtml(html){
    if(!html)return false;
    return /\/sorry\/index|g-recaptcha|consent\.youtube\.com|accounts\.google\.com\/ServiceLogin/i.test(html);
  }
  async fetchRSS(channelId){
    const u=`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
    const ctrl=new AbortController();
    const tid=setTimeout(()=>ctrl.abort(),this.cfg.TIMEOUT);
    let acquired=false;
    try{
      while(this.st.actReq>=this.cfg.CONC)await new Promise(r=>setTimeout(r,200));
      this.st.actReq++;
      acquired=true;
      const res=await fetch(u,{redirect:'manual',signal:ctrl.signal});
      if(this.isBlockedResponse(res)){
        const reason=`YouTube RSS blocked/redirected (${res.type==='opaqueredirect'?'redirect':res.status})`;
        const err=new Error(reason);
        err.isRateLimit=true;
        err.noRetry=true;
        throw err;
      }
      if(!res.ok)return null;
      const text=await res.text();
      return this.parseRSS(text);
    }catch(e){
      if(e.isRateLimit||e.name==='TypeError'){
        const err=new Error(e.message||'YouTube RSS request blocked');
        err.isRateLimit=true;
        err.noRetry=true;
        throw err;
      }
      return null;
    }finally{
      clearTimeout(tid);
      if(acquired)this.st.actReq=Math.max(0,this.st.actReq-1);
    }
  }
  parseRSS(xmlText){
    try{
      if(!xmlText||!xmlText.includes('<feed'))return null;
      const entries=[];
      const entryRegex=/<entry>(.*?)<\/entry>/gs;
      let match;
      while((match=entryRegex.exec(xmlText))!==null){
        const entry=match[1];
        const idMatch=entry.match(/<yt:videoId>(.*?)<\/yt:videoId>/)||entry.match(/<id>.*?video:(.*?)<\/id>/);
        const titleMatch=entry.match(/<title>(.*?)<\/title>/);
        const pubMatch=entry.match(/<published>(.*?)<\/published>/);
        const viewsMatch=entry.match(/views="(\d+)"/);
        if(idMatch&&titleMatch){
          const videoId=idMatch[1];
          const title=titleMatch[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"');
          const published=pubMatch?pubMatch[1]:'';
          const pubTS=published?new Date(published).getTime():Date.now();
          const viewCountNum=viewsMatch?parseInt(viewsMatch[1],10):0;
          const views=viewCountNum>0?`${Number(viewCountNum).toLocaleString()} views`:'';
          entries.push({
            id:videoId,
            title:title.trim(),
            url:`https://www.youtube.com/watch?v=${videoId}`,
            published:published?new Date(published).toLocaleDateString():'Recently',
            pubTS,
            discoveredAt:Date.now(),
            thumbnail:`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            views,
            duration:'',
            viewCountNum,
            isLive:false,
            isShort:false
          });
        }
      }
      return entries.sort((a,b)=>b.pubTS-a.pubTS).slice(0,50);
    }catch{return null;}
  }
  normalizeScrapeUrl(url){
    let u=url;
    try{
      const pu=new URL(u);
      pu.protocol='https:';
      if(pu.hostname==='youtube.com'||pu.hostname==='m.youtube.com')pu.hostname='www.youtube.com';
      if(!pu.pathname.endsWith('/videos')&&!pu.pathname.endsWith('/streams')){
        if(pu.pathname.includes('/@')||pu.pathname.includes('/channel/')){
          pu.pathname=pu.pathname.replace(/\/+$/,'')+'/videos';
          pu.search='';
        }
      }
      u=pu.toString();
    }catch{
      u=u.replace(/^https?:\/\/(m\.)?youtube\.com/i,'https://www.youtube.com');
      if(!u.includes('/videos')&&!u.includes('/streams')){
        if(u.includes('/@')||u.includes('/channel/'))u=u.replace(/\/$/,'')+'/videos';
      }
    }
    return u;
  }
  startOrAwaitManualProbe(manual){
    if(!manual)return{probeAllowed:false,waitPromise:null,release:null};
    if(this._probePromise)return{probeAllowed:false,waitPromise:this._probePromise,release:null};
    if(this._manualProbeUsed)return{probeAllowed:false,waitPromise:null,release:null};
    this._manualProbeUsed=true;
    let release=null;
    const p=new Promise(r=>{release=r;});
    this._probePromise=p;
    return{
      probeAllowed:true,
      waitPromise:null,
      release:()=>{
        if(this._probePromise===p)this._probePromise=null;
        release();
      }
    };
  }
  async resolveHandleViaOpenTab(url){
    const handle=this.extractHandle(url);
    if(!handle||!chrome.tabs?.query)return null;
    try{
      const tabs=await chrome.tabs.query({url:'https://www.youtube.com/*'});
      for(const tab of tabs){
        if(!tab.id)continue;
        try{
          const res=await chrome.tabs.sendMessage(tab.id,{action:'resolveHandleInTab',handle});
          if(res?.channelId&&res.channelId.startsWith('UC')){
            await this.cacheChannelId(url,res.channelId,handle);
            return res.channelId;
          }
        }catch{}
      }
    }catch{}
    return null;
  }
  async fetchVids(url,rt=0,manual=false){
    let releaseProbe=null;
    try{
      // 1. Fast path: check for channel ID in URL, cache, or an already-open YouTube tab
      let channelId=await this.resolveCachedChannelId(url);
      if(!channelId){
        channelId=await this.resolveHandleViaOpenTab(url);
      }
      if(channelId){
        const rssVids=await this.fetchRSS(channelId);
        if(rssVids!==null){
          await this.clearBackoff();
          return rssVids;
        }
        const err=new Error('YouTube RSS feed unavailable');
        err.noRetry=true;
        throw err;
      }

      // 2. Respect persisted rate-limit backoff before GET scraping HTML (with 1-probe allowance on manual Check Now)
      let probeAllowed=false;
      let{rateLimitedUntil}=await this.getBackoffState();
      if(Date.now()<rateLimitedUntil){
        const probe=this.startOrAwaitManualProbe(manual);
        probeAllowed=probe.probeAllowed;
        releaseProbe=probe.release;
        if(probe.waitPromise)await probe.waitPromise.catch(()=>{});
        if(!probeAllowed){
          ({rateLimitedUntil}=await this.getBackoffState());
          if(Date.now()<rateLimitedUntil){
            const mins=Math.max(1,Math.ceil((rateLimitedUntil-Date.now())/6e4));
            const err=new Error(`YouTube rate-limited; paused for ${mins}m`);
            err.isRateLimit=true;
            err.noRetry=true;
            throw err;
          }
        }
      }

      // 3. Serialized GET HTML fallback (only when channelId is unknown; never sends POST Origin header)
      const u=this.normalizeScrapeUrl(url);
      return await this.runSerializedHtml(async()=>{
        const{rateLimitedUntil:rlUntil}=await this.getBackoffState();
        if(Date.now()<rlUntil&&!probeAllowed){
          const mins=Math.max(1,Math.ceil((rlUntil-Date.now())/6e4));
          const err=new Error(`YouTube rate-limited; paused for ${mins}m`);
          err.isRateLimit=true;
          err.noRetry=true;
          throw err;
        }
        const ctrl=new AbortController();
        const tid=setTimeout(()=>ctrl.abort(),this.cfg.TIMEOUT);
        try{
          const res=await fetch(u,{redirect:'manual',signal:ctrl.signal});
          if(this.isBlockedResponse(res)){
            const handleLabel=this.extractHandle(url);
            const label=handleLabel?`@${handleLabel}`:u;
            const reason=res.type==='opaqueredirect'?'redirected (likely /sorry or consent)':`HTTP ${res.status}`;
            await this.tripBackoff(`${label}: ${reason}`);
            const err=new Error(`YouTube blocked ${label} (${reason})`);
            err.isRateLimit=true;
            err.noRetry=true;
            throw err;
          }
          if(!res.ok)throw new Error(`HTTP ${res.status}`);
          const html=await res.text();
          const parsed=this.parseHTML(html,url);
          if(!parsed.foundData&&this.isAntiBotHtml(html)){
            await this.tripBackoff('Anti-bot / consent interstitial');
            const err=new Error('YouTube returned an anti-bot or consent page');
            err.isRateLimit=true;
            err.noRetry=true;
            throw err;
          }
          await this.clearBackoff();
          return parsed.videos;
        }finally{clearTimeout(tid);}
      });
    }catch(e){
      if(e.name==='TypeError'){
        await this.tripBackoff(e.message||'Network/CORS block');
        e.isRateLimit=true;
        e.noRetry=true;
      }
      if(!e.noRetry&&!e.isRateLimit&&e.name!=='AbortError'&&rt<this.cfg.RETRIES&&!String(e.message).includes('aborted')){
        await new Promise(r=>setTimeout(r,1e3*(2**rt)));
        return this.fetchVids(url,rt+1,manual);
      }
      throw e;
    }finally{
      if(releaseProbe){
        this._probePromise=null;
        releaseProbe();
      }
    }
  }
  parseHTML(h,channelUrl=null){
    try{
      let d=null;
      for(const p of[/var ytInitialData = ({.*?});/s,/window\["ytInitialData"\] = ({.*?});/s,/ytInitialData":\s*({.*?}),\s*"ytInitialPlayerResponse"/s]){
        const m=h.match(p);
        if(m)try{d=JSON.parse(m[1]);break;}catch{continue;}
      }

      // Cache channelId if discovered via ytInitialData or HTML meta/canonical tags
      const extId=d?.metadata?.channelMetadataRenderer?.externalId||
                  d?.header?.c4TabbedHeaderRenderer?.channelId||
                  d?.responseContext?.serviceTrackingParams?.[0]?.params?.find(p=>p.key==='browse_id')?.value||
                  this.extractChannelIdFromHtml(h);
      if(channelUrl&&extId&&extId.startsWith('UC')){
        this.cacheChannelId(channelUrl,extId);
      }

      if(!d)return{foundData:false,videos:[]};

      const tabs=d?.contents?.twoColumnBrowseResultsRenderer?.tabs||d?.contents?.singleColumnBrowseResultsRenderer?.tabs||[];
      if(!tabs.length)return{foundData:true,videos:[]};
      let vt=tabs.find(t=>t?.tabRenderer?.content?.richGridRenderer?.contents||t?.tabRenderer?.content?.sectionListRenderer);
      if(!vt)return{foundData:true,videos:[]};
      let cnts=[];
      const tc=vt.tabRenderer.content;
      if(tc.richGridRenderer?.contents)cnts=tc.richGridRenderer.contents;
      else if(tc.sectionListRenderer?.contents){
        for(const s of tc.sectionListRenderer.contents){if(s.itemSectionRenderer?.contents)cnts.push(...s.itemSectionRenderer.contents);}
      }
      return{foundData:true,videos:cnts.map(i=>this.parseVR(i)).filter(Boolean).sort((a,b)=>b.pubTS-a.pubTS).slice(0,50)};
    }catch{return{foundData:false,videos:[]};}
  }
  parseVR(item){
    try{
      if(!item)return null;

      // 1. Support legacy videoRenderer
      const vr=item?.richItemRenderer?.content?.videoRenderer||item?.videoRenderer||(item.videoId?item:null);
      if(vr&&vr.videoId){
        const t=vr.title?.runs?.[0]?.text||vr.title?.simpleText||'Untitled';
        const pt=vr.publishedTimeText?.simpleText||vr.publishedTimeText?.runs?.[0]?.text;
        const th=vr.thumbnail?.thumbnails||[];
        const dur=vr.lengthText?.simpleText||'';
        const viewsRaw=vr.viewCountText?.simpleText||vr.shortViewCountText?.simpleText||'';
        let viewCountNum=0;
        try{
          const numM=viewsRaw.toLowerCase().match(/([\d.]+)\s*([kmbt]|thousand|million|billion)?/);
          if(numM){let b=parseFloat(numM[1])||0;const u=numM[2]||'';if(u.startsWith('k')||u.startsWith('thous'))b*=1e3;else if(u.startsWith('m'))b*=1e6;else if(u.startsWith('b'))b*=1e9;viewCountNum=Math.round(b);}
        }catch{}
        const isLive=!!(vr.badges?.some(b=>b.metadataBadgeRenderer?.style==='BADGE_STYLE_TYPE_LIVE_NOW')||vr.thumbnailOverlays?.some(o=>o.thumbnailOverlayTimeStatusRenderer?.style==='LIVE'));
        const isShort=!!(vr.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url?.includes('/shorts/'));
        return{id:vr.videoId,title:t.trim(),url:`https://www.youtube.com/watch?v=${vr.videoId}`,published:pt||'Recently',pubTS:this.parsePT(pt),discoveredAt:Date.now(),thumbnail:th[th.length-1]?.url||`https://i.ytimg.com/vi/${vr.videoId}/hqdefault.jpg`,views:viewsRaw,duration:dur,viewCountNum,isLive,isShort};
      }

      // 2. Support modern lockupViewModel
      const lvm=item?.richItemRenderer?.content?.lockupViewModel||item?.lockupViewModel||(item.contentId?item:null);
      if(lvm){
        const videoId=lvm.contentId||lvm.rendererContext?.commandContext?.onTap?.innertubeCommand?.watchEndpoint?.videoId;
        if(!videoId)return null;

        const meta=lvm.metadata?.lockupMetadataViewModel;
        const title=meta?.title?.content||lvm.rendererContext?.accessibilityContext?.label||'Untitled';

        const thumbSources=lvm.contentImage?.thumbnailViewModel?.image?.sources||[];
        const thumbnail=thumbSources[thumbSources.length-1]?.url||`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

        const overlays=lvm.contentImage?.thumbnailViewModel?.overlays||[];
        let duration='';
        let isLive=false;
        for(const ov of overlays){
          const badges=ov.thumbnailBottomOverlayViewModel?.badges||[];
          for(const b of badges){
            const tbvm=b.thumbnailBadgeViewModel;
            if(tbvm?.text)duration=tbvm.text;
            if(tbvm?.badgeStyle?.includes('LIVE')||tbvm?.text?.toLowerCase()==='live')isLive=true;
          }
        }

        const metaRows=meta?.metadata?.contentMetadataViewModel?.metadataRows||[];
        let viewsRaw='';
        let published='';
        for(const row of metaRows){
          for(const part of(row.metadataParts||[])){
            const text=part.text?.content||'';
            const a11y=part.accessibilityLabel||'';
            if(text.match(/ago/i)||a11y.match(/ago/i)||text.match(/live|now/i)){
              published=a11y||text;
            }else if(text.match(/view/i)||a11y.match(/view/i)||part.leadingIcon?.name?.includes('PLAY')){
              viewsRaw=a11y||(text?`${text} views`:'');
            }
          }
        }

        let viewCountNum=0;
        try{
          const numM=viewsRaw.toLowerCase().match(/([\d.]+)\s*([kmbt]|thousand|million|billion)?/);
          if(numM){let b=parseFloat(numM[1])||0;const u=numM[2]||'';if(u.startsWith('k')||u.startsWith('thous'))b*=1e3;else if(u.startsWith('m'))b*=1e6;else if(u.startsWith('b'))b*=1e9;viewCountNum=Math.round(b);}
        }catch{}

        const isShort=lvm.contentType==='LOCKUP_CONTENT_TYPE_SHORTS';

        return{id:videoId,title:title.trim(),url:`https://www.youtube.com/watch?v=${videoId}`,published:published||'Recently',pubTS:this.parsePT(published),discoveredAt:Date.now(),thumbnail,views:viewsRaw,duration,viewCountNum,isLive,isShort};
      }

      return null;
    }catch{return null;}
  }
  parsePT(tx,baseTime=Date.now()){
    if(!tx)return baseTime-864e5;
    const s=tx.toLowerCase().trim();
    if(s.includes('now')||s.includes('moment')||s.includes('live'))return baseTime;
    if(s.includes('yesterday'))return baseTime-864e5;
    const m=s.match(/(\d+)\s*(second|sec|minute|min|hour|hr|day|d|week|wk|month|mo|year|yr)s?\b/i);
    if(m){
      const amt=parseInt(m[1],10);
      const u=m[2].toLowerCase();
      let mult=864e5;
      if(u.startsWith('sec'))mult=1e3;
      else if(u.startsWith('min'))mult=6e4;
      else if(u.startsWith('h'))mult=36e5;
      else if(u==='d'||u.startsWith('day'))mult=864e5;
      else if(u.startsWith('w'))mult=6048e5;
      else if(u.startsWith('m'))mult=2592e6;
      else if(u.startsWith('y'))mult=31536e6;
      return baseTime-amt*mult;
    }
    return baseTime-864e5;
  }
  async getStVids(url){const k=`videos_${this.hash(url)}`;try{const r=await this.gLoc([k]);return r[k]||[];}catch{return[];}}
  async stVids(url,vids){const k=`videos_${this.hash(url)}`;try{await this.sLoc({[k]:vids.slice(0,this.cfg.CACHE)});}catch{}}
  hash(u){let h=0;for(let i=0;i<u.length;i++)h=((h<<5)-h)+u.charCodeAt(i),h&=h;return Math.abs(h).toString();}
  async getTF(){try{const r=await this.gSync(['timeFilter']);return r.timeFilter||'1day';}catch{return'1day';}}
  async getTFTS(f){
    const now=Date.now();
    if(f==='sincelastvisit'||f==='lastcheck'){try{const r=await this.gLoc(['lastManualCheck']);return r.lastManualCheck||(now-864e5);}catch{return now-864e5;}}
    const mp={'1hour':39e5,'6hour':234e5,'12hour':468e5,'1day':1296e5,'1week':6912e5,'1month':28512e5,'1year':31536e6};
    return now-(mp[f]||mp['1day']);
  }
  async badge(txt,col='#ef4444'){try{await chrome.action.setBadgeText({text:txt.toString()});await chrome.action.setBadgeBackgroundColor({color:col});}catch{}}
  async notif(title,msg,chRes){
    try{
      const s=await this.gSync(['notifications','mutedChannels']);
      if(!s.notifications)return;
      const totNew=chRes.reduce((sm,c)=>sm+(c.newVideos?.length||0),0);
      const mutSet=new Set(s.mutedChannels||[]);
      const chNew=chRes.filter(c=>c.newVideos?.length>0&&!mutSet.has(this.hash(c.channelUrl)));
      let nm=msg;
      if(chNew.length>0){nm=`${chNew[0].newVideos[0].title} - ${chNew[0].channelTitle}`;if(totNew>1)nm+=` (+${totNew-1} more)`;}
      const nid=await chrome.notifications.create({type:'basic',iconUrl:'icons/icon48.png',title,message:nm});
      setTimeout(()=>chrome.notifications.clear(nid),this.cfg.NOTIF_TO);
    }catch{}
  }
  async getWV(){try{const r=await this.gLoc(['watchedVideos']);return r.watchedVideos||{};}catch{return{};}}
  async markW(vid){try{const w=await this.getWV();w[vid]=Date.now();await this.sLoc({watchedVideos:w});return{success:true};}catch(e){throw e;}}
  async clrW(){try{await this.sLoc({watchedVideos:{}});return{success:true};}catch(e){throw e;}}
  chkAll(manual=false){
    if(this._chkPromise)return this._chkPromise;
    this._chkPromise=this._runChkAll(manual).finally(()=>{this._chkPromise=null;});
    return this._chkPromise;
  }
  async _runChkAll(manual=false){
    const st=Date.now();
    this._manualProbeUsed=false;
    try{
      await this.badge('...','#f59e0b');
      this.st.stats.tot++;
      const bm=await this.getChBm();
      if(!bm.length){await this.stChRes([]);await this.badge('');return;}
      const tf=await this.getTF();
      const fts=await this.getTFTS(tf);
      const wv=await this.getWV();
      let totNew=0,okCh=0;
      const chRes=await Promise.all(bm.map(async b=>{
        try{
          const res=await this.procCh(b,fts,wv,manual);
          if(res){
            totNew+=res.newVideos?.length||0;
            if(!res.stale)okCh++;
          }
          return res;
        }catch(e){return{channelTitle:b.title,channelUrl:b.url,error:e.message,newVideos:[],filteredVideos:[],totalVideos:[]};}
      }));
      const cleanRes=chRes.filter(Boolean);
      await this.stChRes(cleanRes,tf);
      const firstErr=cleanRes.find(c=>c.error||c.warning);
      const hadErrors=Boolean(firstErr);
      if(totNew>0){
        await this.badge(totNew>99?'99+':totNew.toString(),'#22c55e');
        if(manual||totNew>=3)await this.notif('New Videos Found!',`Found ${totNew} new videos`,cleanRes.filter(c=>c.newVideos?.length>0));
      }else if(hadErrors&&okCh===0){
        await this.badge('!','#ef4444');
      }else{
        await this.badge('');
      }
      const dur=Date.now()-st;
      const statusUpdate={
        lastCheck:Date.now(),
        lastCheckSuccess:!hadErrors,
        lastCheckDuration:dur,
        channelsChecked:bm.length,
        successfulChannels:okCh
      };
      if(hadErrors){
        statusUpdate.lastError=firstErr.error||firstErr.warning;
        statusUpdate.lastErrorTime=Date.now();
      }else{
        statusUpdate.lastError='';
      }
      await this.sLoc(statusUpdate);
      if(manual)await this.sLoc({lastManualCheck:Date.now()});
      if(hadErrors&&okCh===0)this.st.stats.fail++;else this.st.stats.ok++;
    }catch(e){
      await this.badge('!','#ef4444');
      await this.sLoc({lastCheck:Date.now(),lastCheckSuccess:false,lastError:e.message,lastErrorTime:Date.now()});
      this.st.stats.fail++;
    }
  }
  async procCh(bm,fts,wv={},manual=false){
    try{
      const cur=await this.fetchVids(bm.url,0,manual);
      const st=await this.getStVids(bm.url);
      const stIds=new Set(st.map(v=>v.id));
      let nw=cur.filter(v=>!stIds.has(v.id));
      let flt=cur.filter(v=>v.pubTS>=fts);
      if(!manual){nw=nw.filter(v=>!wv[v.id]);flt=flt.filter(v=>!wv[v.id]);}
      if(nw.length>0||(st.length===0&&cur.length>0))await this.stVids(bm.url,cur);
      return{channelTitle:bm.title,channelUrl:bm.url,newVideos:nw,filteredVideos:flt,totalVideos:cur,lastChecked:Date.now(),videoCount:cur.length};
    }catch(e){
      const st=await this.getStVids(bm.url);
      if(st.length>0){
        let flt=st.filter(v=>v.pubTS>=fts);
        if(!manual)flt=flt.filter(v=>!wv[v.id]);
        return{channelTitle:bm.title,channelUrl:bm.url,newVideos:[],filteredVideos:flt,totalVideos:st,lastChecked:Date.now(),videoCount:st.length,stale:true,warning:e.message};
      }
      throw e;
    }
  }
  async stChRes(res,tf){try{await this.sLoc({channelResults:res,lastTimeFilter:tf,lastResultsUpdate:Date.now()});}catch{}}
  async updStat(){try{await this.gLoc(['lastCheck','lastCheckSuccess','lastError']);}catch{}}
  async getWL(){try{const r=await this.gLoc(['watchLaterVideos']);return r.watchLaterVideos||[];}catch{return[];}}
  async addWL(v){
    try{
      if(!v?.id||!v.url)throw new Error('Invalid video object');
      const ex=await this.getWL();
      if(ex.find(vd=>vd.id===v.id))return{success:true,alreadyExists:true};
      const itm={id:v.id,title:v.title||'Untitled',url:v.url,channelTitle:v.channelTitle||'Unknown',published:v.published||'Unknown',addedAt:Date.now(),thumbnail:v.thumbnail||''};
      ex.unshift(itm);
      if(ex.length>1000)ex.length=1000;
      await this.sLoc({watchLaterVideos:ex});
      return{success:true,item:itm};
    }catch(e){throw e;}
  }
  async rmWL(vid){try{if(!vid)throw new Error('Missing videoId');const ex=await this.getWL();const flt=ex.filter(v=>v.id!==vid);if(flt.length===ex.length)return{success:true,notFound:true};await this.sLoc({watchLaterVideos:flt});return{success:true};}catch(e){throw e;}}
  async clrWL(){try{await this.sLoc({watchLaterVideos:[]});return{success:true};}catch(e){throw e;}}
  async getTranscript(videoId){
    try{
      const res=await fetch(`https://www.youtube.com/api/timedtext?v=${videoId}&lang=en`);
      if(res.ok){
        const xml=await res.text();
        const parts=[];
        const regex=/<text[^>]*>(.*?)<\/text>/g;
        let m;
        while((m=regex.exec(xml))!==null){
          let t=m[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&#39;/g,"'").replace(/&quot;/g,'"');
          parts.push(t);
        }
        if(parts.length)return{success:true,transcript:parts.join(' ').slice(0,10000)};
      }
      return{success:false,error:'No English captions found for this video.'};
    }catch(e){return{success:false,error:e.message};}
  }
}

const mon=new YouTubeChannelMonitor();

chrome.runtime.onMessage.addListener((msg,sender,sendRes)=>{
  const acts={
    checkNow:async()=>{await mon.chkAll(true);return mon.gLoc(['lastCheckSuccess','lastError','rateLimitedUntil']).then(r=>({success:true,...r}));},
    getStatus:()=>mon.gLoc(['lastCheck','lastCheckSuccess','lastCheckDuration','channelsChecked','successfulChannels','lastError','lastErrorTime','rateLimitedUntil','rlBackoff','lastRateLimitReason']).then(r=>({...r,stats:mon.st.stats,isInitialized:mon.st.init})),
    registerChannelId:()=>mon.registerChannelId(msg),
    clearCache:async()=>{const itms=await mon.gLoc(null);const ks=Object.keys(itms).filter(k=>k.startsWith('videos_'));if(ks.length)await chrome.storage.local.remove(ks);return{success:true,clearedItems:ks.length};},
    markVideoWatched:()=>mon.markW(msg.videoId),
    getWatchedVideos:()=>mon.getWV().then(w=>({success:true,watchedVideos:w})),
    clearWatchedVideos:()=>mon.clrW(),
    getWatchLater:()=>mon.getWL().then(lst=>({success:true,list:lst,count:lst.length})),
    addToWatchLater:()=>mon.addWL(msg.video),
    removeFromWatchLater:()=>mon.rmWL(msg.videoId),
    clearWatchLater:()=>mon.clrWL(),
    getBookmarkFolders:()=>mon.getBmFolders().then(folders=>({success:true,folders})),
    getVideoTranscript:()=>mon.getTranscript(msg.videoId),
    removeManyFromWatchLater:async()=>{try{const ids=msg.videoIds||[];if(!Array.isArray(ids)||!ids.length)return{success:true,removed:0};const ex=await mon.getWL();const idSet=new Set(ids);const flt=ex.filter(v=>!idSet.has(v.id));await mon.sLoc({watchLaterVideos:flt});return{success:true,removed:ex.length-flt.length};}catch(e){return{success:false,error:e.message};}},
    checkChannelNow:async()=>{try{const{url,title}=msg.channel||{};if(!url)throw new Error('Missing channel url');mon._manualProbeUsed=false;const tf=await mon.getTF();const fts=await mon.getTFTS(tf);const wv=await mon.getWV();const res=await mon.procCh({url,title},fts,wv,true);const d=await mon.gLoc(['channelResults']);let lst=d.channelResults||[];const idx=lst.findIndex(c=>c.channelUrl===url);if(idx>=0)lst[idx]=res;else lst.unshift(res);await mon.stChRes(lst,tf);return{success:true,result:res};}catch(e){return{success:false,error:e.message};}},
    openFeedTab:async()=>{try{const feedUrl=chrome.runtime.getURL('feed.html');const[existing]=await chrome.tabs.query({url:feedUrl});if(existing){await chrome.tabs.update(existing.id,{active:true});await chrome.windows.update(existing.windowId,{focused:true});}else{await chrome.tabs.create({url:feedUrl,active:true});}return{success:true};}catch(e){return{success:false,error:e.message};}}
  };
  const act=acts[msg.action];
  if(act){act().then(sendRes).catch(err=>sendRes({success:false,error:err.message}));return true;}
});

chrome.runtime.onInstalled.addListener(async(det)=>{
  if(det.reason==='install'){
    await mon.sSync({checkInterval:15,timeFilter:'1day',notifications:false,autoOpen:'current',hideWatched:false,mutedChannels:[],bookmarkFolder:'Vid',feedViewMode:'grid',contentFilter:'all'});
    await mon.sLoc({installDate:Date.now(),watchLaterVideos:[],watchedVideos:{},features:{watchedVideoTracking:true}});
    setTimeout(()=>chrome.notifications.create({type:'basic',iconUrl:'icons/icon48.png',title:'YouTube Channel Monitor Installed!',message:'Create a "Vid" bookmarks folder with YouTube channels to get started.'}),2e3);
  }else if(det.reason==='update'){
    const ex=await mon.gLoc(['watchedVideos']);
    if(!ex.watchedVideos)await mon.sLoc({watchedVideos:{}});
    const prf=await mon.gSync(['hideWatched','checkInterval','timeFilter','notifications','autoOpen','mutedChannels','bookmarkFolder','feedViewMode','contentFilter']);
    const toSet={};
    if(prf.hideWatched===undefined)toSet.hideWatched=false;
    if(prf.checkInterval===undefined)toSet.checkInterval=15;
    if(prf.timeFilter===undefined)toSet.timeFilter='1day';
    if(prf.notifications===undefined)toSet.notifications=false;
    if(prf.autoOpen===undefined)toSet.autoOpen='current';
    if(prf.bookmarkFolder===undefined)toSet.bookmarkFolder='Vid';
    if(prf.feedViewMode===undefined)toSet.feedViewMode='grid';
    if(prf.contentFilter===undefined)toSet.contentFilter='all';
    if(!Array.isArray(prf.mutedChannels))toSet.mutedChannels=[];
    if(Object.keys(toSet).length)await mon.sSync(toSet);
  }
});

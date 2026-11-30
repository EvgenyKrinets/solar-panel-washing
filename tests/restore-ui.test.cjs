const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function loadCard(FixedDate = Date) {
  const classes = new Map();
  const context = {
    Date: FixedDate,
    HTMLElement: class {},
    customElements: {
      get: name => classes.get(name),
      define: (name, klass) => classes.set(name, klass),
    },
    window: { customCards: [], confirm: () => true },
    console: { info() {} },
    clearTimeout, setTimeout,
  };
  const code = fs.readFileSync("custom_components/solar_panel_washing_dashboard/solar-panel-washing.js", "utf8");
  vm.runInNewContext(code, context, { filename: "solar-panel-washing.js" });
  const Card = classes.get("solar-panel-washing-card");
  assert.ok(Card, "dashboard custom element is registered");
  const card = new Card();
  card.config = { language: "ru" };
  card._hass = { states: {} };
  card._restoreOpen = true;
  return card;
}

test("Unix seconds, numeric string, milliseconds, and ISO time all display as 2026", () => {
  const card = loadCard();
  const millis = Date.parse("2026-10-18T09:25:00Z");
  const seconds = millis / 1000;
  for (const value of [seconds, String(seconds), millis, new Date(millis).toISOString()]) {
    assert.equal(card.historyDate(value)?.getTime(), millis);
    assert.match(card.historyTimeText(value), /2026/);
    assert.doesNotMatch(card.historyTimeText(value), /1970/);
  }
  for (const value of [null, "", "not-a-time", 1000, NaN, Infinity]) {
    assert.equal(card.historyDate(value), null);
  }
});

test("One restoration menu exposes only date/time and historical load", () => {
  const card=loadCard();
  card._restoreMode="latest"; // Former mode must be ignored.
  const html=card.restorePanel();
  assert.match(html,/data-restore-datetime/);
  assert.match(html,/data-restore-load/);
  assert.doesNotMatch(html,/data-restore-method|data-restore-confirm-latest|data-restore-settings-now/);
  assert.match(html,/все настройки и 7 счётчиков/);
  const settings=card.fullHistorySettings();
  assert.equal(settings.length,45);
  assert.equal(new Set(settings).size,45);
  assert.equal(settings.filter(id=>id.startsWith("switch.")).length,14);
  assert.equal(settings.filter(id=>id.startsWith("select.")).length,8);
  assert.equal(settings.filter(id=>id.startsWith("number.")).length,23);
});

test("Recorder loads all settings and counters at the same selected time",async()=>{
  const card=loadCard();
  card._restoreAt=card.localUsageTime(new Date("2026-10-18T09:25:00Z"));
  card.querySelector=()=>null;
  card.render=()=>{};
  card._hass.callWS=async msg=>{
    assert.equal(msg.type,"history/history_during_period");
    assert.equal(msg.entity_ids.length,52);
    return Object.fromEntries(msg.entity_ids.map((id,i)=>[id,[{
      s:id.startsWith("switch.")?"on":id.startsWith("select.")?"Water":String(i+1),
      lu:Date.parse("2026-10-18T09:24:59Z")/1000,
    }]]).reverse());
  };
  await card.loadWaterHistory();
  assert.equal(Object.keys(card._restoreSettings).length,45);
  assert.equal(card._restorePreview.length,7);
  assert.equal(card._restorePreview[0].value,46);
  assert.match(card.restorePanel(),/data-restore-confirm-history/);
  assert.doesNotMatch(card.restorePanel(),/1970/);
});

test("Auto follows the Home Assistant locale and selected languages override it",()=>{
  const card=loadCard();
  card.config.language="auto";
  for (const [locale, expected, label] of [["en-US","en","Water counters"], ["ru-RU","ru","Копия сохранена в Home Assistant."], ["he-IL","he","הגיבוי נשמר ב-Home Assistant."]]) {
    card._hass.language=locale;
    assert.equal(card.language(),expected);
    assert.equal(card.t(expected==="en"?"Water counters":"Saved in Home Assistant."),label);
  }
  card.config.language="en";
  assert.equal(card.language(),"en");
});

test("Incomplete Recorder plus no durable complete HA snapshot cannot restore",async()=>{
  const card=loadCard();
  card._restoreAt="2026-10-18T09:25";
  card.querySelector=()=>null;
  card.render=()=>{};
  let count=0;
  card._hass.callWS=async msg=>{
    count++;
    if(msg.type==="solar_panel_washing_dashboard/controller_snapshot_at")return null;
    return [[]];
  };
  await card.loadWaterHistory();
  assert.equal(count,2);
  assert.equal(card._restorePreview,null);
  assert.equal(card._restoreSettings,null);
  assert.match(card._restoreError,/полной копии/);
});

test("Selected date restores all 45 settings and seven counters with one HA service",async()=>{
  const card=loadCard();
  card._restorePreview=Array.from({length:7},(_,i)=>({value:i+1,time:"2026-10-18T09:25:00Z"}));
  card._restoreSettings=Object.fromEntries(card.fullHistorySettings().map(id=>[id,id.startsWith("switch.")?"off":id.startsWith("select.")?"Water":10]));
  card._restoreStamp="2026-10-18T09:25:00Z";
  card._restoreAt="2026-10-18T09:25";
  card.state=()=> "off";
  card.render=()=>{};
  const requests=[];
  card._hass.services={solar_panel_washing_dashboard:{restore_historical_state:{}}};
  card._hass.callService=async(domain,service,payload)=>{requests.push({domain,service,payload});};
  await card.restoreWaterHistory();
  assert.equal(requests.length,1);
  assert.equal(requests[0].domain,"solar_panel_washing_dashboard");
  assert.equal(requests[0].service,"restore_historical_state");
  assert.equal(Object.keys(requests[0].payload.settings).length,45);
  assert.equal(requests[0].payload.counters.length,7);
  assert.equal(requests[0].payload.recorded_at,"2026-10-18T09:25:00Z");
});

test("Date picker stays mounted while HA reports new meter values and native popup moves focus", () => {
  const card=loadCard();
  const handlers=new Map();
  const input={
    value:"2026-10-20T17:30",
    matches:selector=>selector.includes("[data-restore-datetime]"),
    closest:selector=>selector.includes("[data-restore-datetime]")?input:null
  };
  card.addEventListener=(type,handler)=>{
    const listeners=handlers.get(type)||[];
    listeners.push(handler);
    handlers.set(type,listeners);
  };
  card.querySelector=selector=>selector==="[data-restore-datetime]"?input:null;
  card.contains=()=>true;
  card.innerHTML="picker still mounted";
  card.connectedCallback();
  handlers.get("pointerdown")[0]({target:input});
  assert.equal(card._restoreDatePickerEngaged,true);
  assert.equal(card.isEditing(),true);
  // Native date/time popups may blur the HTML input. HA pushes another
  // sensor reading while the popup remains open.
  card.hass={states:{"sensor.solar_panel_washing_total_water":{state:"808.25",attributes:{}}},language:"ru"};
  card.render();
  assert.equal(card.innerHTML,"picker still mounted");
  assert.equal(card._restoreOpen,true);
  assert.equal(card._restoreAt,"2026-10-20T17:30");
  assert.equal(card._pendingRender,true);
  // Clicking Load History exits the native picker and allows an update.
  handlers.get("pointerdown")[0]({target:{closest:()=>null}});
  assert.equal(card._restoreDatePickerEngaged,false);
  assert.equal(card._restoreAt,"2026-10-20T17:30");
  assert.equal(card.isEditing(),false);
});

test("Water Consumption offers week, month and custom dates without duplicate restore controls",()=>{
  const card=loadCard();
  const week=card.waterUsagePanel();
  assert.match(week,/data-water-period="week"/);
  assert.match(week,/data-water-period="month"/);
  assert.match(week,/data-water-period="calendar"/);
  assert.match(week,/data-water-period="custom"/);
  card._usageMode="custom";
  const custom=card.waterUsagePanel();
  assert.match(custom,/data-water-range-start/);
  assert.match(custom,/data-water-range-end/);
  assert.match(custom,/data-water-usage-load/);
  assert.doesNotMatch(custom,/data-restore-confirm/);
});

test("Meter usage is a positive difference, not the absolute cumulative total",()=>{
  const card=loadCard();
  const start=new Date("2026-10-19T00:00:00Z"),end=new Date("2026-10-19T10:00:00Z");
  const rows=[[
    {s:"808.20",lu:Date.parse("2026-10-18T23:59:59Z")/1000},
    {s:"820.40",lu:Date.parse("2026-10-19T02:00:00Z")/1000},
    {s:"823.91",lu:Date.parse("2026-10-19T08:00:00Z")/1000}
  ]];
  const r=card.waterUsageFromHistory(rows,start,end);
  assert.ok(Math.abs(r.value-15.71)<1e-9);
  assert.equal(r.approx,false);
  assert.equal(r.source,"history");
});

test("A counter reset is handled without negative usage",()=>{
  const card=loadCard();
  const start=new Date("2026-10-19T00:00:00Z"),end=new Date("2026-10-19T10:00:00Z");
  const r=card.waterUsageFromHistory([[
    {state:"1000",last_updated:"2026-10-18T23:59:00Z"},
    {state:"4",last_updated:"2026-10-19T01:00:00Z"},
    {state:"12",last_updated:"2026-10-19T08:00:00Z"}
  ]],start,end);
  assert.equal(r.value,0);
  assert.equal(r.resets,true);
  assert.equal(r.unresolvedReset,true);
  assert.equal(r.approx,true);
  const partial=card.waterUsageFromHistory([[{state:"9",last_updated:"2026-10-19T08:00:00Z"}]],start,end);
  assert.equal(partial.value,0);
  assert.equal(partial.partial,true);
  assert.equal(partial.approx,true);
});

test("A 30-day range combines hourly meter states with recent Recorder readings",async()=>{
  const now=Date.parse("2026-11-30T14:53:00Z"),hour=3600000,day=24*hour;
  class FixedDate extends Date {
    constructor(...args){super(...(args.length?args:[now]));}
    static now(){return now;}
  }
  const card=loadCard(FixedDate);
  card.render=()=>{};
  const id=card.waterCounterIds()[0],calls=[];
  const start=now-30*day,firstRecorded=now-10*day;
  const startHour=Math.floor(start/hour)*hour;
  const hourly=Array.from({length:481},(_,i)=>({
    end:startHour+i*hour,state:i===120?0:i===230?3000:2000,sum:9000+i*500
  }));
  card._hass.callWS=async msg=>{
    calls.push(msg);
    if(msg.type==="history/history_during_period"){
      return {[id]:[
        {state:"unavailable",last_updated:firstRecorded-1000},
        {state:"3000",last_updated:firstRecorded},
        {state:"3672.60",last_updated:now-60000}
      ]};
    }
    return {[id]:hourly};
  };
  // A stable state before and after a transient drop remains a single counter.
  for(let i=231;i<hourly.length;i++)hourly[i].state=3000;
  await card.loadWaterUsage("month");
  assert.deepEqual(Array.from(calls[1].types),["state"]);
  assert.equal(calls[1].period,"hour");
  assert.equal(calls[0].start_time,new Date(start-day).toISOString());
  assert.equal(card._usageResult.source,"mixed");
  assert.equal(card._usageResult.approx,true);
  assert.equal(card._usageResult.partial,false);
  assert.ok(Math.abs(card._usageResult.value-1672.60)<1e-9);
  assert.doesNotMatch(card.waterUsagePanel(),/Неполная история/);
});

test("A past calendar month is estimated from hourly states when raw history is gone",()=>{
  const card=loadCard();
  const start=new Date("2026-08-31T21:00:00Z"),end=new Date("2026-09-30T21:00:00Z");
  const hour=3600000;
  const rows=Array.from({length:721},(_,i)=>({end:start.getTime()+i*hour,
    state:i<120?200:i<360?250:420,sum:1200+i*500}));
  const result=card.waterUsageFromHistory([],start,end,{[card.waterCounterIds()[0]]:rows});
  assert.equal(result.value,220);
  assert.equal(result.source,"statistics");
  assert.equal(result.approx,true);
  assert.equal(result.partial,false);
});

test("Calendar month ends now and starts at midnight in Home Assistant's timezone",async()=>{
  const now=Date.parse("2026-11-01T00:15:00Z");
  class FixedDate extends Date {
    constructor(...args){super(...(args.length?args:[now]));}
    static now(){return now;}
  }
  const card=loadCard(FixedDate);
  card.render=()=>{};
  card._hass.config={time_zone:"Asia/Jerusalem"};
  card._hass.callWS=async msg=>{
    assert.equal(msg.type,"history/history_during_period");
    assert.equal(msg.start_time,"2026-10-30T22:00:00.000Z");
    assert.equal(msg.end_time,"2026-11-01T00:15:00.000Z");
    return [[{state:"3000",last_updated:"2026-10-31T21:55:00Z"}]];
  };
  await card.loadWaterUsage("calendar");
  assert.equal(card._usageResult.start,"2026-10-31T22:00:00.000Z");
  assert.equal(card._usageResult.value,0);
  assert.equal(card._usageResult.partial,false);
  assert.equal(card.parseUsageTime("2026-10-25T01:30").toISOString(),"2026-10-24T22:30:00.000Z");
  assert.ok(Number.isNaN(card.parseUsageTime("2026-03-27T02:30").getTime()));
});

test("An unavailable interval is named and its water is not counted as observed",()=>{
  const card=loadCard();
  const start=new Date("2026-10-19T00:00:00Z"),end=new Date("2026-10-22T00:00:00Z");
  const result=card.waterUsageFromHistory([[
    {state:"1200",last_updated:"2026-10-19T00:00:00Z"},
    {state:"1200",last_updated:"2026-10-20T00:00:00Z"},
    {state:"unavailable",last_updated:"2026-10-20T02:00:00Z"},
    {state:"1260",last_updated:"2026-10-21T02:00:00Z"},
    {state:"1280",last_updated:"2026-10-21T20:00:00Z"},
  ]],start,end);
  assert.equal(result.value,20);
  assert.equal(result.partial,true);
  assert.equal(result.gaps.length,1);
  assert.equal(result.gaps[0][0],Date.parse("2026-10-20T02:00:00Z"));
  assert.equal(result.gaps[0][1],Date.parse("2026-10-21T02:00:00Z"));
  card._usageResult={...result,start,end};
  assert.match(card.waterUsagePanel(),/Пропуск истории/);
});

test("Brief unchanged reconnects preserve coverage but brief changed readings do not",()=>{
  const card=loadCard();
  const start=new Date("2026-10-19T00:00:00Z"),end=new Date("2026-10-19T02:00:00Z");
  const rows=[
    {state:"1200",last_updated:"2026-10-19T00:00:00Z"},
    {state:"unavailable",last_updated:"2026-10-19T01:00:00Z"},
    {state:"1200",last_updated:"2026-10-19T01:00:02Z"},
    {state:"1220",last_updated:"2026-10-19T01:15:00Z"}
  ];
  const stable=card.waterUsageFromHistory([rows],start,end);
  assert.equal(stable.value,20);
  assert.equal(stable.partial,false);
  rows[2].state="1210";
  const changed=card.waterUsageFromHistory([rows],start,end);
  assert.equal(changed.value,10);
  assert.equal(changed.partial,true);
});

test("Custom calendar and chosen times persist while new HA sensor states arrive",()=>{
  const card=loadCard();
  const handlers=new Map();
  const from={value:"2026-10-18T10:30",matches:x=>x.includes("[data-water-range-start]"),closest:x=>x.includes("[data-water-range-start]")?from:null};
  const to={value:"2026-10-20T13:45",matches:x=>x.includes("[data-water-range-end]"),closest:x=>x.includes("[data-water-range-end]")?to:null};
  card.addEventListener=(event,fn)=>handlers.set(event,[...(handlers.get(event)||[]),fn]);
  card.querySelector=selector=>selector==="[data-water-range-start]"?from:selector==="[data-water-range-end]"?to:null;
  card.contains=()=>true;
  card.innerHTML="calendar remains mounted";
  card.connectedCallback();
  handlers.get("pointerdown")[0]({target:from});
  card.hass={states:{"sensor.solar_panel_washing_total_water":{state:"999.99",attributes:{}}},language:"ru"};
  card.render();
  assert.equal(card._restoreDatePickerEngaged,true);
  assert.equal(card.innerHTML,"calendar remains mounted");
  assert.equal(card._usageStartAt,from.value);
  assert.equal(card._usageEndAt,to.value);
  handlers.get("pointerdown")[0]({target:to});
  card.render();
  assert.equal(card.innerHTML,"calendar remains mounted");
  handlers.get("pointerdown")[0]({target:{closest:()=>null}});
  assert.equal(card._restoreDatePickerEngaged,false);
  assert.equal(card._usageStartAt,from.value);
  assert.equal(card._usageEndAt,to.value);
});

test("Water usage never trusts corrupt hourly statistics after phantom meter reset",async()=>{
  const card=loadCard();card.render=()=>{};
  const calls=[];
  card._hass.callWS=async msg=>{
    calls.push(msg.type);
    if(msg.type==="recorder/statistics_during_period"){
      assert.deepEqual(Array.from(msg.types),["state"]);
      return {[card.waterCounterIds()[0]]:[{end:Date.now()-31*86400000,sum:9000}]};
    }
    const before=new Date(Date.now()-11*86400000).toISOString();
    const after=new Date(Date.now()-30000).toISOString();
    const dip=new Date(Date.now()-4*86400000).toISOString();
    const restore=new Date(Date.now()-4*86400000+10000).toISOString();
    return [[
      {state:"0",last_updated:before},
      {state:"950",last_updated:new Date(Date.now()-8*86400000).toISOString()},
      {state:"0",last_updated:dip},
      {state:"950",last_updated:restore},
      {state:"1606.09",last_updated:after}
    ]];
  };
  await card.loadWaterUsage("month");
  assert.deepEqual(calls,["history/history_during_period","recorder/statistics_during_period"]);
  assert.equal(card._usageResult.value,1606.09);
  assert.equal(card._usageResult.resets,true);
  calls.length=0;
  await card.loadWaterUsage("week");
  assert.deepEqual(calls,["history/history_during_period"]);
  assert.ok(card._usageResult.value<=1606.09);
});

test("Transient 808 L drop and recovery adds no phantom litres",()=>{
  const card=loadCard();
  const start=new Date("2026-10-20T00:00:00Z");
  const end=new Date("2026-10-21T19:00:00Z");
  const records=[[
    {state:"690",last_updated:"2026-10-19T23:59:59Z"},
    {state:"808",last_updated:"2026-10-20T05:00:00Z"},
    {state:"0",last_updated:"2026-10-20T15:00:00Z"},
    {state:"808",last_updated:"2026-10-20T15:00:06Z"},
    {state:"924",last_updated:"2026-10-21T06:00:00Z"}
  ]];
  const result=card.waterUsageFromHistory(records,start,end);
  assert.equal(result.value,234);
  assert.equal(result.resets,true);
  assert.equal(result.unresolvedReset,false);
  assert.equal(result.approx,false);
  assert.match(card.t("Temporary counter drop ignored"),/Временное падение/);
});

test("Restored older value followed by recovery counts only new lifetime highs",()=>{
  const card=loadCard();
  const start=new Date("2026-10-20T00:00:00Z");
  const end=new Date("2026-10-21T19:00:00Z");
  const records=[[
    {s:"808",lu:Date.parse("2026-10-19T23:59:59Z")/1000},
    {s:"2",lu:Date.parse("2026-10-20T15:00:00Z")/1000},
    {s:"690",lu:Date.parse("2026-10-20T15:05:00Z")/1000},
    {s:"923.91",lu:Date.parse("2026-10-21T06:00:00Z")/1000}
  ]];
  const result=card.waterUsageFromHistory(records,start,end);
  assert.ok(Math.abs(result.value-115.91)<1e-8);
  assert.equal(result.unresolvedReset,false);
});

test("Missing start baseline is displayed as partial, not replaced by absent statistics",async()=>{
  const card=loadCard();
  card.render=()=>{};
  const seen=[];
  card._hass.callWS=async msg=>{
    seen.push(msg.type);
    if(msg.type==="history/history_during_period"){
      return [[
        {state:"1250",last_updated:new Date(Date.now()-5*86400000).toISOString()},
        {state:"1390",last_updated:new Date(Date.now()-4*86400000).toISOString()},
        {state:"1606.09",last_updated:new Date(Date.now()-60000).toISOString()}
      ]];
    }
    throw Error("No long-term statistics");
  };
  await card.loadWaterUsage("week");
  assert.equal(card._usageError,"");
  assert.equal(card._usageResult.partial,true);
  assert.equal(card._usageResult.approx,true);
  assert.ok(Math.abs(card._usageResult.value-356.09)<1e-7);
  assert.deepEqual(seen,["history/history_during_period","recorder/statistics_during_period"]);
});

test("A 23-day range reports available Recorder data instead of inflated HA sums",async()=>{
  const card=loadCard();card.render=()=>{};
  const seen=[];
  card._usageStartAt=card.localUsageTime(new Date(Date.now()-23*86400000));
  card._usageEndAt=card.localUsageTime(new Date(Date.now()-60000));
  card._hass.callWS=async msg=>{
    seen.push(msg.type);
    return [[
      {state:"0",last_updated:new Date(Date.now()-9*86400000).toISOString()},
      {state:"808",last_updated:new Date(Date.now()-6*86400000).toISOString()},
      {state:"0",last_updated:new Date(Date.now()-4*86400000).toISOString()},
      {state:"808",last_updated:new Date(Date.now()-4*86400000+5000).toISOString()},
      {state:"1606.09",last_updated:new Date(Date.now()-120000).toISOString()}
    ]];
  };
  await card.loadWaterUsage("custom");
  assert.equal(card._usageError,"");
  assert.equal(card._usageResult.value,1606.09);
  assert.equal(card._usageResult.partial,true);
  assert.deepEqual(seen,["history/history_during_period","recorder/statistics_during_period"]);
});


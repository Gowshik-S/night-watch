/**
 * The report page's look: a dark plum night fading into warm paper. Amber is the accent, red marks
 * only what went wrong. Text colours keep at least 4.5:1 contrast on their background.
 */
export const PAGE_STYLE = `
:root{--night:#1A1026;--plum:#3A2550;--paper:#FBF6EC;--ink:#241A30;--soft:#5A4D66;--line:#DDD0BC;--amber:#FFB547;--red:#B3261E;--green:#8FD6A8}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:#EDE4D3;color:var(--ink);font:400 19px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.sheet{max-width:1200px;margin:0 auto;background:var(--paper)}
h1,h2,h3,p,ul,dl,dd{margin:0;padding:0}
ul{list-style:none}
header{background:var(--night);color:var(--paper);padding:48px 64px 40px}
.brand{display:flex;justify-content:space-between;gap:8px 24px;flex-wrap:wrap;color:var(--amber);font-weight:600}
.brand span:last-child{color:#D9CDE4;font-weight:400}
h1{font-size:76px;line-height:1.02;letter-spacing:-.03em;font-weight:750;margin:36px 0 10px}
.date{font-size:24px;color:#D9CDE4}
.verdict{font-size:32px;line-height:1.3;font-weight:600;text-wrap:balance;margin-top:32px;padding-left:20px;border-left:6px solid var(--amber)}
.dawn{height:72px;background:linear-gradient(180deg,var(--night) 0%,#4B3058 35%,#C99A7B 72%,var(--paper) 100%)}
main{padding:16px 64px 24px}
section,.notes{margin-top:64px}
h2{font-size:38px;line-height:1.15;letter-spacing:-.02em;font-weight:700;margin-bottom:12px}
h3{font-size:22px;line-height:1.3;font-weight:650;margin-bottom:6px}
.lead{color:var(--soft);max-width:44em;margin-bottom:24px}
.numbers{display:grid;grid-template-columns:repeat(4,1fr);margin-top:0}
.numbers div{display:flex;flex-direction:column;padding:4px 20px 4px 24px;border-left:2px solid var(--line)}
.numbers div:first-child{border-left:0;padding-left:0}
.numbers dt{order:2;font-weight:650;line-height:1.3;margin-top:8px}
.numbers .big{order:1;font-size:80px;line-height:1;font-weight:750;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.numbers .big small{font-size:32px;letter-spacing:-.01em;font-weight:600}
.numbers .sub{order:3;color:var(--soft);font-size:17px}
.bad{color:var(--red)}
.strip{background:var(--night);color:var(--paper);border-radius:14px;padding:28px 32px 24px}
.scroll{overflow-x:auto}
.scroll:focus-visible{outline:3px solid var(--amber);outline-offset:6px}
.scroll svg{display:block;width:100%;min-width:760px;height:auto}
svg text{fill:var(--paper);font-family:inherit}
.row{font-size:18px;font-weight:600}
.hour{font-size:16px;text-anchor:middle;font-variant-numeric:tabular-nums}
.tick{stroke:var(--plum);stroke-width:1.5}
.midnight{stroke:#A892BC;stroke-dasharray:4 4}
.track{stroke:var(--plum);stroke-width:1.5}
.mark{--c:var(--paper);fill:var(--c);stroke:var(--night);stroke-width:1.5}
.mark.flood{--c:var(--amber)}
.mark.scan{--c:#C6A6F2}
.mark.password{--c:#F4DDBB}
.mark.ssh{--c:#8EC5F0}
.mark.rush{--c:var(--green)}
.mark.watched{fill:var(--night);stroke:var(--c);stroke-width:3}
.legend{display:flex;flex-wrap:wrap;gap:6px 28px;margin-top:20px;padding-top:18px;border-top:1.5px solid var(--plum);font-size:17px}
.legend li{display:flex;align-items:center;gap:8px}
.legend svg{width:24px;height:24px;flex:none}
.wrong h2{font-size:54px;color:var(--red)}
.reasons>li{display:grid;grid-template-columns:104px 1fr;gap:4px 24px;padding:20px 0;border-top:2px solid var(--line);break-inside:avoid}
.reasons .count{font-size:56px;line-height:1;font-weight:750;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.reasons .text{font-size:23px;line-height:1.4;max-width:38em;overflow-wrap:anywhere}
.reasons .minor .text{font-size:19px}
.reasons .minor .count{font-size:36px;color:var(--soft)}
.ids{color:var(--soft);margin-top:6px;font-variant-numeric:tabular-nums}
.restarts{margin-top:32px}
.restarts li{margin-top:6px}
.needs .count{color:var(--ink)}
.links{display:flex;flex-wrap:wrap;gap:6px 24px;margin-top:10px}
a{color:#5B2A86;font-weight:600;text-underline-offset:3px}
a:focus-visible{outline:3px solid var(--plum);outline-offset:3px}
.did{display:grid;grid-template-columns:3fr 2fr;gap:32px 64px}
.bars li{display:grid;grid-template-columns:13em 1fr 2.5em;align-items:center;gap:16px;padding:8px 0}
.bars .bar{height:14px;border-radius:7px;background:var(--plum)}
.bars b{font-size:22px;text-align:right;font-variant-numeric:tabular-nums}
.facts li{padding:10px 0;border-top:1.5px solid var(--line);overflow-wrap:anywhere}
.facts li:first-child{border-top:0;padding-top:4px}
.notes{background:#FFF0D2;border:2px dashed #A86A00;border-radius:14px;padding:32px 36px;break-inside:avoid}
.notes h2{font-size:30px}
.notes h3{font-size:19px;margin-top:20px}
.notes li{margin-top:6px;padding-left:18px;border-left:4px solid var(--amber)}
footer{padding:24px 64px 48px;color:var(--soft);font-size:17px}
footer p{border-top:2px solid var(--line);padding-top:20px}
@media (max-width:760px){
body{font-size:17px}
header{padding:28px 20px 24px}
h1{font-size:50px;margin-top:28px}
.date{font-size:19px}
.verdict{font-size:24px;padding-left:14px}
.dawn{height:48px}
main{padding:8px 20px 16px}
section,.notes{margin-top:48px}
.numbers{grid-template-columns:1fr 1fr;gap:32px 0;margin-top:0}
.numbers div:nth-child(odd){border-left:0;padding-left:0}
.numbers .big{font-size:58px}
.numbers .big small{font-size:24px}
h2{font-size:30px}
.wrong h2{font-size:40px}
.strip{padding:20px 16px}
.reasons>li{grid-template-columns:56px 1fr;gap:4px 14px}
.reasons .count{font-size:38px}
.reasons .minor .count{font-size:26px}
.reasons .text{font-size:19px}
.reasons .minor .text{font-size:17px}
.did{grid-template-columns:1fr}
.bars li{grid-template-columns:9.5em 1fr 2em;gap:10px}
.notes{padding:24px 20px}
footer{padding:16px 20px 32px}
}
@media print{
@page{margin:10mm}
body{font-size:12pt;background:var(--paper)}
.sheet{max-width:none}
header{padding:28px 36px}
main,footer{padding-left:36px;padding-right:36px}
h1{font-size:52px;margin-top:20px}
.verdict{font-size:24px;margin-top:20px}
section,.notes{margin-top:36px}
.numbers{grid-template-columns:repeat(4,1fr);margin-top:0}
.numbers div,.numbers div:nth-child(odd){padding:0 8px 0 14px;border-left:2px solid var(--line)}
.numbers div:first-child{padding-left:0;border-left:0}
.numbers .big{font-size:48px}
.numbers .big small{font-size:18px}
.numbers dt{font-size:11pt}
.numbers .sub{font-size:10pt}
.legend{font-size:10pt}
.night{break-inside:avoid}
.scroll{overflow:visible}
.scroll svg{min-width:0}
h2,h3{break-after:avoid}
}
`;

window.__ModuleLoader__.load({
  id: "dsh-memory-keeper",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const SETTINGS_GLOBAL = "__DSH_MEMORY_KEEPER_SETTINGS__";
    const TOKEN_HEADER = "x-memory-keeper-token";
    const STYLE_ID = "dsh-memory-keeper-style";

    const CSS = `
[data-dsh-memory-keeper]{--mk-accent:var(--dsw-alias-brand-primary-new-colorprimary-new-color,#4176e6);--mk-on-accent:var(--dsw-alias-label-on-color,#fff);color:var(--dsw-alias-label-primary,#1f2329);font-size:13px;line-height:20px;container-type:inline-size}
[data-dsh-memory-keeper] *{box-sizing:border-box}
[data-dsh-memory-keeper] .mk-root{display:flex;flex-direction:column;gap:16px;padding:4px 0 24px}
[data-dsh-memory-keeper] .mk-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
[data-dsh-memory-keeper] .mk-title-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
[data-dsh-memory-keeper] .mk-title{margin:0;font-size:16px;line-height:24px;font-weight:600}
[data-dsh-memory-keeper] .mk-sub{margin:4px 0 0;color:var(--dsw-alias-label-secondary,#646a73);font-size:12px;line-height:18px;max-width:560px}
[data-dsh-memory-keeper] .mk-btn{height:30px;padding:0 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;cursor:pointer;white-space:nowrap}
[data-dsh-memory-keeper] .mk-btn:hover:not(:disabled){border-color:var(--mk-accent,#4176e6)}
[data-dsh-memory-keeper] .mk-btn:disabled{opacity:.5;cursor:default}
[data-dsh-memory-keeper] .mk-btn.primary{background:var(--mk-accent,#4176e6);border-color:transparent;color:var(--mk-on-accent,#fff)}
[data-dsh-memory-keeper] .mk-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
[data-dsh-memory-keeper] .mk-tile{padding:12px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));background:var(--dsw-alias-bg-layer-1,#fff);min-width:0}
[data-dsh-memory-keeper] .mk-tile-label{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#646a73);margin-bottom:4px}
[data-dsh-memory-keeper] .mk-tile-value{font-size:15px;line-height:22px;font-weight:600;word-break:break-word}
[data-dsh-memory-keeper] .mk-tile-value.mk-compact{font-size:13px;line-height:20px;font-weight:500}
[data-dsh-memory-keeper] .mk-tile-sub{margin-top:2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#8f959e);word-break:break-word}
[data-dsh-memory-keeper] .mk-card{padding:14px 16px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));background:var(--dsw-alias-bg-layer-1,#fff)}
[data-dsh-memory-keeper] .mk-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px}
[data-dsh-memory-keeper] .mk-card-title{margin:0;font-size:13px;line-height:20px;font-weight:600}
[data-dsh-memory-keeper] .mk-kv{display:grid;grid-template-columns:148px minmax(0,1fr);gap:4px 14px;padding:8px 0}
[data-dsh-memory-keeper] .mk-kv + .mk-kv{border-top:1px dashed var(--dsw-alias-border-l2,rgba(0,0,0,.08))}
[data-dsh-memory-keeper] .mk-kv-label{font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary,#646a73);word-break:break-word}
[data-dsh-memory-keeper] .mk-kv-value{min-width:0;font-size:12.5px;line-height:20px;word-break:break-word}
[data-dsh-memory-keeper] .mk-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
[data-dsh-memory-keeper] .mk-pill{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;line-height:18px;font-weight:600;white-space:nowrap}
[data-dsh-memory-keeper] .mk-pill.ok{color:#067647;background:rgba(18,183,106,.14)}
[data-dsh-memory-keeper] .mk-pill.warn{color:#b54708;background:rgba(247,144,9,.16)}
[data-dsh-memory-keeper] .mk-pill.bad{color:#b42318;background:rgba(240,68,56,.14)}
[data-dsh-memory-keeper] .mk-pill.muted{color:var(--dsw-alias-label-secondary,#646a73);background:var(--dsw-alias-bg-skeleton,rgba(127,127,127,.14))}
[data-dsh-memory-keeper] .mk-banner{padding:9px 12px;border-radius:6px;font-size:12.5px;line-height:19px;word-break:break-word}
[data-dsh-memory-keeper] .mk-banner.bad{background:rgba(240,68,56,.12);color:#b42318}
[data-dsh-memory-keeper] .mk-banner.ok{background:rgba(18,183,106,.12);color:#067647}
[data-dsh-memory-keeper] .mk-banner.info{background:var(--dsw-alias-bg-skeleton,rgba(127,127,127,.12));color:inherit}
[data-dsh-memory-keeper] .mk-banner.warn{background:rgba(247,144,9,.14);color:#b54708}
[data-dsh-memory-keeper] .mk-manual-result{white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto}
[data-dsh-memory-keeper] .mk-error-text{color:#b42318;margin-top:4px}
[data-dsh-memory-keeper] .mk-steps{margin:8px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}
[data-dsh-memory-keeper] .mk-step{display:flex;gap:6px;flex-wrap:wrap;align-items:baseline;font-size:12px;line-height:18px}
[data-dsh-memory-keeper] .mk-step-name{font-weight:600}
[data-dsh-memory-keeper] .mk-step-ms{color:var(--dsw-alias-label-tertiary,#8f959e);font-size:11px}
[data-dsh-memory-keeper] .mk-step-err{color:#b42318}
[data-dsh-memory-keeper] .mk-subblock{margin-top:8px;padding:8px 10px;border-radius:6px;background:var(--dsw-alias-bg-skeleton,rgba(127,127,127,.08));font-size:12px;line-height:19px}
[data-dsh-memory-keeper] .mk-subblock strong{font-weight:600}
[data-dsh-memory-keeper] .mk-path{font-family:ui-monospace,SFMono-Regular,Consolas,"Cascadia Mono",monospace;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#8f959e);word-break:break-all}
[data-dsh-memory-keeper] .mk-checks{display:flex;flex-direction:column}
[data-dsh-memory-keeper] .mk-check{padding:8px 0}
[data-dsh-memory-keeper] .mk-check + .mk-check{border-top:1px dashed var(--dsw-alias-border-l2,rgba(0,0,0,.08))}
[data-dsh-memory-keeper] .mk-check-main{display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap}
[data-dsh-memory-keeper] .mk-check-label{font-size:12.5px;line-height:20px;font-weight:600}
[data-dsh-memory-keeper] .mk-check-detail{flex:1 1 180px;min-width:0;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary,#646a73);word-break:break-word}
[data-dsh-memory-keeper] .mk-check .mk-path{margin:3px 0 0 0}
[data-dsh-memory-keeper] .mk-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 18px}
[data-dsh-memory-keeper] .mk-field{display:flex;flex-direction:column;gap:5px;min-width:0}
[data-dsh-memory-keeper] .mk-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#646a73)}
[data-dsh-memory-keeper] .mk-input{width:100%;height:32px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.15));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;outline:none}
[data-dsh-memory-keeper] .mk-input:focus{border-color:var(--mk-accent,#4176e6);box-shadow:0 0 0 2px rgba(77,107,254,.16)}
[data-dsh-memory-keeper] .mk-input:disabled{opacity:.6}
[data-dsh-memory-keeper] .mk-num{max-width:132px;font-variant-numeric:tabular-nums}
[data-dsh-memory-keeper] .mk-time-row{display:flex;align-items:center;gap:8px}
[data-dsh-memory-keeper] .mk-colon{color:var(--dsw-alias-label-secondary,#646a73);font-weight:600}
[data-dsh-memory-keeper] .mk-hint{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#8f959e);word-break:break-word}
[data-dsh-memory-keeper] .mk-para{margin:12px 0 0}
[data-dsh-memory-keeper] .mk-save-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:14px;padding-top:12px;border-top:1px dashed var(--dsw-alias-border-l2,rgba(0,0,0,.1))}
[data-dsh-memory-keeper] .mk-save-status{flex:1 1 180px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#646a73);word-break:break-word}
[data-dsh-memory-keeper] .mk-save-status.ok{color:#067647}
[data-dsh-memory-keeper] .mk-save-status.warn{color:#b54708}
[data-dsh-memory-keeper] .mk-save-status.bad{color:#b42318}
[data-dsh-memory-keeper] .mk-actions{display:flex;gap:8px;flex-wrap:wrap}
[data-dsh-memory-keeper] .mk-muted{color:var(--dsw-alias-label-secondary,#646a73)}
[data-dsh-memory-keeper] .mk-small{font-size:11.5px;line-height:17px}
@container (max-width:520px){
  [data-dsh-memory-keeper] .mk-kv{grid-template-columns:1fr;gap:1px}
  [data-dsh-memory-keeper] .mk-grid{grid-template-columns:1fr}
}
`;

    function ensureStyle() {
      if (typeof document === "undefined" || typeof document.createElement !== "function") return;
      if (document.getElementById(STYLE_ID)) return;
      const el = document.createElement("style");
      el.id = STYLE_ID;
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    function resolveApi() {
      const page = typeof globalThis !== "undefined" ? globalThis[SETTINGS_GLOBAL] : null;
      if (!page || typeof page.url !== "string" || !page.url) {
        const err = new Error("没有拿到插件设置页入口：请刷新页面，或重新启用 dsh-memory-keeper 后再试。");
        err.status = 0;
        throw err;
      }
      const u = new URL(page.url, window.location.origin);
      const token = u.searchParams.get("token") || "";
      // 始终走当前页面同源路径：DSH Desktop 页面是 dsh-app://app，而宿主注入的 url
      // 写的是 127.0.0.1:<随机端口>。跨源直接请求本机端口会被 CORS 拦成 Failed to fetch；
      // 同源相对路径由桌面外壳带认证转发到宿主（浏览器里当前 origin 本来也是宿主）。
      const base = u.pathname.replace(/\/+$/, "") + "/api";
      return { token, base };
    }

    async function request(method, path, body) {
      const { token, base } = resolveApi();
      const headers = { "accept": "application/json", [TOKEN_HEADER]: token };
      if (body !== undefined) headers["content-type"] = "application/json";
      let res;
      try {
        res = await fetch(base + path, { method, headers, cache: "no-store", body: body !== undefined ? JSON.stringify(body) : undefined });
      } catch (netErr) {
        const err = new Error("无法连接本机 DSH 的插件设置接口。");
        err.network = true;
        throw err;
      }
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      if (!res.ok) {
        const err = new Error((data && data.error) || ("请求失败（HTTP " + res.status + "）"));
        err.status = res.status;
        throw err;
      }
      return data || {};
    }

    function toDraft(cfg) {
      return {
        timezone: cfg && cfg.timezone ? String(cfg.timezone) : "",
        hour: cfg && cfg.hour !== undefined ? String(cfg.hour) : "",
        minute: cfg && cfg.minute !== undefined ? String(cfg.minute) : "",
        scanHours: cfg && cfg.scanHours !== undefined ? String(cfg.scanHours) : "",
        dailyInjectMaxChars: cfg && cfg.dailyInjectMaxChars !== undefined ? String(cfg.dailyInjectMaxChars) : "",
      };
    }

    function isDirty(draft, cfg) {
      if (!draft || !cfg) return false;
      return String(cfg.timezone) !== draft.timezone || String(cfg.hour) !== draft.hour || String(cfg.minute) !== draft.minute
        || String(cfg.scanHours) !== draft.scanHours || String(cfg.dailyInjectMaxChars) !== draft.dailyInjectMaxChars;
    }

    function validateDraft(draft, payload) {
      if (!draft.timezone || !payload.timezone) return "时区不能为空。";
      if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(payload.timezone)) return "时区只能包含字母、数字、/、_、+、-，最多 64 个字符。";
      if (String(draft.hour).trim() === "" || !Number.isInteger(payload.hour) || payload.hour < 0 || payload.hour > 23) return "小时必须是 0–23 的整数。";
      if (String(draft.minute).trim() === "" || !Number.isInteger(payload.minute) || payload.minute < 0 || payload.minute > 59) return "分钟必须是 0–59 的整数。";
      if (String(draft.scanHours).trim() === "" || !Number.isInteger(payload.scanHours) || payload.scanHours < 1 || payload.scanHours > 720) return "扫描窗口必须是 1–720 的整数（小时）。";
      if (String(draft.dailyInjectMaxChars).trim() === "" || !Number.isInteger(payload.dailyInjectMaxChars) || payload.dailyInjectMaxChars < 0 || payload.dailyInjectMaxChars > 200000) return "白天暂存注入上限必须是 0–200000 的整数（字符）。";
      return "";
    }

    function pad2(n) { return String(n).padStart(2, "0"); }

    function fmtTime(value, tz) {
      if (!value) return "—";
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return String(value);
      try {
        return new Intl.DateTimeFormat("zh-CN", {
          timeZone: tz || undefined, year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", hourCycle: "h23",
        }).format(d).replace(/\//g, "-");
      } catch { return String(value); }
    }

    const STEP_LABELS = {
      backup: "① 备份记忆",
      manifest: "② 校验备份清单",
      index: "③ 重建索引",
      "daily-check": "④ 每日自检",
      dailyCheck: "④ 每日自检",
      scan: "⑤ 扫描近段会话",
    };

    function runStatusText(status) {
      return ({ delivered: "已投递整理任务", "no-new-material": "无新材料，未唤醒模型", failed: "失败", ok: "成功" })[status] || status || "—";
    }

    function Pill(props) {
      return h("span", { className: "mk-pill " + props.tone }, props.children);
    }

    function Steps(props) {
      const steps = Array.isArray(props.steps) ? props.steps : [];
      if (!steps.length) return null;
      return h("ul", { className: "mk-steps" },
        steps.map((s, i) => h("li", { className: "mk-step", key: i },
          h(Pill, { tone: s.ok ? "ok" : "bad" }, s.ok ? "通过" : "失败"),
          h("span", { className: "mk-step-name" }, STEP_LABELS[s.name] || s.name || "步骤"),
          s.ms ? h("span", { className: "mk-step-ms" }, s.ms + " ms") : null,
          s.summary ? h("span", null, s.summary) : null,
          s.error ? h("span", { className: "mk-step-err" }, s.error) : null)));
    }

    function KV(props) {
      return h("div", { className: "mk-kv" },
        h("div", { className: "mk-kv-label" }, props.label),
        h("div", { className: "mk-kv-value" }, props.children));
    }

    function Section(props) {
      return h("section", { className: "mk-card" },
        h("div", { className: "mk-card-head" },
          h("h3", { className: "mk-card-title" }, props.title),
          props.extra ? h("div", { className: "mk-muted mk-small" }, props.extra) : null),
        props.children);
    }

    function Field(props) {
      return h("div", { className: "mk-field" },
        h("label", { className: "mk-label" }, props.label),
        props.children,
        props.hint ? h("span", { className: "mk-hint" }, props.hint) : null);
    }

    function RunBlock(props) {
      const r = props.run;
      if (!r) return h("span", { className: "mk-muted" }, "尚无");
      const tz = props.tz;
      return h("div", null,
        h("div", { className: "mk-line" },
          h(Pill, { tone: r.status === "failed" ? "bad" : r.status === "delivered" ? "ok" : "muted" }, runStatusText(r.status)),
          h("span", null, fmtTime(r.at, tz) + " · slot " + (r.slot || "—") + " · " + (r.trigger || "—") + " · 第 " + (r.attempt || 1) + " 次")),
        r.error ? h("div", { className: "mk-error-text" }, r.error) : null,
        h(Steps, { steps: r.steps }),
        r.report ? h("div", { className: "mk-path", style: { marginTop: "4px" } }, "回执：" + r.report) : null);
    }

    function TestBlock(props) {
      const t = props.test;
      if (!t) return h("span", { className: "mk-muted" }, "尚未");
      return h("div", null,
        h("div", { className: "mk-line" },
          h(Pill, { tone: t.ok ? "ok" : "bad" }, t.ok ? "通过" : "失败"),
          h("span", null, fmtTime(t.at, props.tz))),
        t.error ? h("div", { className: "mk-error-text" }, t.error) : null,
        props.showSteps !== false ? h(Steps, { steps: t.steps }) : null);
    }

    function SettingsTab() {
      const [status, setStatus] = useState(null);
      const [config, setConfig] = useState(null);
      const [draft, setDraft] = useState(null);
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState("");
      const [notice, setNotice] = useState("");
      const [noticeTone, setNoticeTone] = useState("");
      const [manualRunning, setManualRunning] = useState(false);
      const [manualArmed, setManualArmed] = useState(false);
      const [manualNotice, setManualNotice] = useState(null);

      const dirty = isDirty(draft, config);
      const dirtyRef = useRef(dirty);
      const savingRef = useRef(saving);
      dirtyRef.current = dirty;
      savingRef.current = saving;
      const hasStatus = Boolean(status);

      const load = useCallback(async () => {
        setLoading(true);
        setError("");
        setNotice("");
        setNoticeTone("");
        try {
          const data = await request("GET", "/state");
          setStatus(data.status || null);
          if (data.config) setConfig(data.config);
          setDraft(toDraft(data.config));
        } catch (err) {
          setError(err && err.message ? err.message : String(err));
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => {
        ensureStyle();
        load();
      }, [load]);

      useEffect(() => {
        if (!hasStatus) return undefined;
        const timer = setInterval(async () => {
          if (savingRef.current || dirtyRef.current) return;
          try {
            const data = await request("GET", "/state");
            if (data && data.status && !savingRef.current && !dirtyRef.current) setStatus(data.status);
          } catch { /* 下一轮再试 */ }
        }, 15000);
        return () => clearInterval(timer);
      }, [hasStatus]);

      const onField = (key) => (ev) => {
        const value = ev && ev.target ? ev.target.value : "";
        setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
        setError("");
        setNotice("");
        setNoticeTone("");
      };

      const save = useCallback(async () => {
        if (!draft || !config || savingRef.current) return;
        const payload = {
          timezone: draft.timezone.trim(),
          hour: Number(draft.hour),
          minute: Number(draft.minute),
          scanHours: Number(draft.scanHours),
          dailyInjectMaxChars: Number(draft.dailyInjectMaxChars),
        };
        const invalid = validateDraft(draft, payload);
        if (invalid) {
          setError(invalid);
          setNotice("");
          return;
        }
        setSaving(true);
        savingRef.current = true;
        setError("");
        setNotice("");
        setNoticeTone("");
        try {
          const data = await request("POST", "/config", payload);
          if (data.changed) {
            setNotice("已保存，插件正在重启以应用新设置，页面即将刷新…");
            setNoticeTone("ok");
            window.setTimeout(() => { try { window.location.reload(); } catch { /* ignore */ } }, 1600);
          } else {
            if (data.config) {
              setConfig(data.config);
              setDraft(toDraft(data.config));
            }
            if (data.status) setStatus(data.status);
            setNotice("没有改动，未写入配置。");
            setNoticeTone("");
            setSaving(false);
            savingRef.current = false;
          }
        } catch (err) {
          if (err && err.status) {
            setError(err.message || String(err));
            setNotice("");
            setSaving(false);
            savingRef.current = false;
          } else {
            setNotice("保存请求已发出，插件可能正在重启；稍后会刷新页面确认。若没生效，请刷新后重新保存。");
            setNoticeTone("warn");
            window.setTimeout(() => { try { window.location.reload(); } catch { /* ignore */ } }, 2400);
          }
        }
      }, [draft, config]);

      const resetDraft = () => {
        if (!config) return;
        setDraft(toDraft(config));
        setError("");
        setNotice("");
        setNoticeTone("");
      };

      const runManual = useCallback(async () => {
        if (manualRunning) return;
        setManualArmed(false);
        setManualRunning(true);
        setManualNotice({ tone: "info", text: "手动更新进行中：正在备份、自检、扫描并投递整理任务，请稍候…" });
        try {
          const data = await request("POST", "/manual-run", {});
          if (data && data.status) setStatus(data.status);
          const res = (data && data.result) || {};
          if (data && data.ok) {
            setManualNotice({ tone: res.delivered ? "ok" : "warn", text: String(res.text || "手动更新已完成。") });
          } else {
            setManualNotice({ tone: "bad", text: String((data && data.text) || res.text || "手动更新失败，未完成。") });
          }
        } catch (err) {
          setManualNotice({ tone: "bad", text: "手动更新没有完成：" + (err && err.message ? err.message : String(err)) });
        } finally {
          setManualRunning(false);
          // 运行后状态可能已变（忙碌/最近运行/水位线），补拉一次最新快照。
          try {
            const fresh = await request("GET", "/state");
            if (fresh && fresh.status) setStatus(fresh.status);
          } catch { /* 保留手动更新的提示 */ }
        }
      }, [manualRunning]);

      const header = h("div", { className: "mk-head" },
        h("div", null,
          h("div", { className: "mk-title-row" },
            h("h2", { className: "mk-title" }, "记忆整理 · dsh-memory-keeper"),
            status ? h(Pill, { tone: status.busy ? "warn" : "ok" }, status.busy ? "任务进行中" : "v" + status.version) : null),
          h("p", { className: "mk-sub" }, "白天暂存与每日整理的状态、常用设置和手动更新。点“手动更新”会立即跑一次真实整理并唤醒模型；不会自动改设置。")),
        h("button", { className: "mk-btn", type: "button", disabled: loading || saving || manualRunning, onClick: load }, loading ? "读取中…" : "重新读取"));

      const children = [header];

      if (error) children.push(h("div", { className: "mk-banner bad", role: "alert", key: "error" }, error));
      if (!status && loading) children.push(h("div", { className: "mk-card mk-muted", key: "loading" }, "正在读取插件状态…"));
      if (status && notice) children.push(h("div", { className: "mk-banner " + (noticeTone || "info"), key: "notice" }, notice));

      if (status) {
        const s = status;
        const tz = s.timezone || (s.schedule && s.schedule.timezone) || "";
        const okCount = s.checks.filter((c) => c.status === "ok").length;
        const warnCount = s.checks.filter((c) => c.status === "warn").length;
        const badCount = s.checks.filter((c) => c.status === "fail").length;

        children.push(h("div", { className: "mk-tiles", key: "tiles" },
          h("div", { className: "mk-tile" },
            h("div", { className: "mk-tile-label" }, "下一拍"),
            h("div", { className: "mk-tile-value" }, s.schedule.nextLocal || "算不出来"),
            h("div", { className: "mk-tile-sub" }, s.schedule.timezone)),
          h("div", { className: "mk-tile" },
            h("div", { className: "mk-tile-label" }, "待执行"),
            h("div", { className: "mk-tile-value mk-compact" }, s.schedule.due.text || "—"),
            h("div", { className: "mk-tile-sub" }, "水位线 " + (s.schedule.lastHandledSlot || "（空）"))),
          h("div", { className: "mk-tile" },
            h("div", { className: "mk-tile-label" }, "官方 memory 联动"),
            h("div", { className: "mk-tile-value" }, s.official.ok ? "正常" : "不可用"),
            h("div", { className: "mk-tile-sub" }, s.official.ok ? ("dsh-soul-md v" + (s.official.version || "?")) : (s.official.code || "检查失败")))));

        if (s.lastError) children.push(h("div", { className: "mk-banner warn", key: "lastError" }, "插件最近错误：" + s.lastError));

        const mu = s.manualUpdates || { count: 0, recordedEntries: 0, skippedEntries: 0, last: null };
        const manualBusy = Boolean(s.busy) || manualRunning;
        const manualChildren = [
          h("p", { className: "mk-hint", key: "manual-desc", style: { margin: "0 0 10px" } },
            "立即执行备份 → 索引 → 每日自检 → 扫描 → 交给「记忆整理」会话，会唤醒模型并可能写入长期记忆；整理仍需该会话确认后才归档。手动确认完成后会记入“手动更新记录”：到点自动整理时先读取这些记录，只整理剩下没被记录的暂存条目，不重复整理。"),
        ];
        if (manualNotice) manualChildren.push(h("div", { className: "mk-banner mk-manual-result " + (manualNotice.tone || "info"), role: "status", key: "manual-notice" }, manualNotice.text));
        manualChildren.push(h("div", { className: "mk-hint", key: "manual-last", style: { margin: "8px 0 10px" } },
          mu.count
            ? "手动更新记录 " + mu.count + " 条 · 已记录 " + mu.recordedEntries + " 条暂存；最近：" + fmtTime(mu.last && mu.last.completedAt, tz) + "（slot " + ((mu.last && mu.last.slot) || "—") + "，本次 " + ((mu.last && mu.last.entries) || 0) + " 条）" + (mu.skippedEntries ? "；当前自动整理按记录跳过 " + mu.skippedEntries + " 条" : "")
            : "尚无已完成的手动更新记录；自动整理按日常方式处理全部待整理暂存。"));
        manualChildren.push(h("div", { className: "mk-actions", key: "manual-actions" }, manualArmed && !manualRunning
          ? [
            h("span", { className: "mk-save-status warn", key: "manual-confirm-text" }, "会真实唤醒模型并消耗额度，确认现在开始？"),
            h("button", { className: "mk-btn primary", type: "button", key: "manual-confirm", onClick: runManual }, "确认开始"),
            h("button", { className: "mk-btn", type: "button", key: "manual-cancel", onClick: () => setManualArmed(false) }, "取消"),
          ]
          : h("button", { className: "mk-btn primary", type: "button", disabled: manualBusy || loading || saving, onClick: () => { setManualNotice(null); setManualArmed(true); } }, manualRunning ? "手动更新中…" : (s.busy ? "插件正忙…" : "手动更新…"))));
        children.push(h(Section, { title: "手动更新（提前整理）", key: "manual", extra: "真实运行 · 可随时重新读取状态" }, manualChildren));

        const statusRows = [
          h(KV, { label: "现在", key: "now" }, s.nowLocal + "（" + s.timezone + "）" + (s.busy ? " · 任务进行中" : "")),
          h(KV, { label: "定时", key: "sched" }, "每日 " + pad2(s.schedule.hour) + ":" + pad2(s.schedule.minute) + "（" + s.schedule.timezone + "）"),
          h(KV, { label: "待执行", key: "due" }, h("div", null,
            h("div", null, s.schedule.due.text || "—"),
            s.schedule.retry ? h("div", { className: "mk-hint" }, "重试：slot " + (s.schedule.retry.slot || "—") + " 已失败 " + s.schedule.retry.attempts + "/" + s.schedule.retry.maxAttempts + " 次，nextAt " + (s.schedule.retry.nextAt || "—") + (s.schedule.retry.lastError ? " · " + s.schedule.retry.lastError : "")) : null)),
          h(KV, { label: "专用会话", key: "session" }, "「" + s.session.title + "」" + (s.session.id ? " · " + s.session.id : " · 尚未创建")),
          h(KV, { label: "最近正式运行", key: "lastRun" }, h(RunBlock, { run: s.lastRun, tz })),
          h(KV, { label: "最近确定性自检", key: "lastTest" }, h(TestBlock, { test: s.lastTest, tz })),
          h(KV, { label: "最近投递测试", key: "lastDelivery" }, s.lastDeliveryTest
            ? h("div", null,
              h("div", { className: "mk-line" },
                h(Pill, { tone: s.lastDeliveryTest.ok ? "ok" : "bad" }, s.lastDeliveryTest.ok ? "已投递" : "失败"),
                h("span", null, fmtTime(s.lastDeliveryTest.at, tz) + (s.lastDeliveryTest.sessionId ? " · " + s.lastDeliveryTest.sessionId : ""))),
              s.lastDeliveryTest.error ? h("div", { className: "mk-error-text" }, s.lastDeliveryTest.error) : null)
            : h("span", { className: "mk-muted" }, "尚未")),
          h(KV, { label: "当前记忆快照", key: "memory" }, s.memory.summary),
          h(KV, { label: "白天暂存（自有库）", key: "daily" }, s.daily.summary + (s.daily.manualSkippedEntries ? "；已按手动更新记录跳过 " + s.daily.manualSkippedEntries + " 条" : "")),
          h(KV, { label: "暂存注入", key: "inject" }, s.injection.enabled
            ? "开，上限 " + s.injection.maxChars + " 字符（order " + s.injection.order + "，动态读取，不写入 core/topics）"
            : "关（dailyInjectMaxChars = 0）"),
        ];
        if (s.pendingReceipt) {
          const p = s.pendingReceipt;
          statusRows.push(h(KV, { label: "待确认整理批次", key: "pending" }, h("div", null,
            h("div", { className: "mk-line" },
              h(Pill, { tone: p.confirmedAt ? "ok" : "warn" }, p.confirmedAt ? "已确认，待归档" : "等待发起会话确认"),
              h("span", null, (p.batchId || "（旧格式无编号）") + " · slot " + (p.slot || "—") + " · " + fmtTime(p.at, tz))),
            h("div", { className: "mk-hint", style: { marginTop: "4px" } }, p.confirmedAt
              ? "已确认；等发起会话空闲且原文指纹校验通过后才归档并写完成回执。"
              : "尚未确认：确认前不归档原文、不写完成回执，下一拍会带上未确认条目重试。确认由发起整理的会话调用 confirm-curation 完成，本页面不代确认。"),
            p.liveDiff ? h("div", { className: "mk-hint", style: { marginTop: "4px" } }, "相对唤醒前的当前变化：" + p.liveDiff) : null,
            p.dailyFiles && p.dailyFiles.length ? h("div", { className: "mk-hint", style: { marginTop: "4px" } }, "本批暂存日：" + p.dailyFiles.join("、")) : null)));
        }
        if (s.lastReceipt) {
          const r = s.lastReceipt;
          statusRows.push(h(KV, { label: "最近整理回执", key: "receipt" }, h("div", null,
            h("div", null, fmtTime(r.at, tz) + " · slot " + (r.slot || "—")),
            r.summary ? h("div", { className: "mk-hint" }, r.summary) : null,
            r.report ? h("div", { className: "mk-path", style: { marginTop: "4px" } }, "回执文件：" + r.report) : null,
            r.warnings && r.warnings.length ? h("div", { className: "mk-subblock" }, h("strong", null, "体检提醒"), h("div", null, r.warnings.join("；"))) : null,
            r.curation ? h("div", { className: "mk-subblock" }, h("strong", null, "整理确认"), h("div", null, r.curation.batchId + " · " + r.curation.confirmedAt + (r.curation.summary ? " — " + r.curation.summary : ""))) : null,
            r.dailyArchived && r.dailyArchived.length ? h("div", { className: "mk-hint", style: { marginTop: "4px" } }, "已归档暂存：" + r.dailyArchived.map((f) => f.name + "（" + f.bytes + " 字节 / " + f.action + "）").join("、")) : null)));
        }
        children.push(h(Section, { title: "运行状态", key: "status" }, statusRows));

        children.push(h(Section, {
          title: "环境自检",
          key: "checks",
          extra: "通过 " + okCount + " · 提醒 " + warnCount + " · 失败 " + badCount,
        }, h("div", { className: "mk-checks" },
          s.checks.map((c) => h("div", { className: "mk-check", key: c.id },
            h("div", { className: "mk-check-main" },
              h(Pill, { tone: c.status === "ok" ? "ok" : c.status === "fail" ? "bad" : "warn" }, c.status === "ok" ? "通过" : c.status === "fail" ? "失败" : "提醒"),
              h("span", { className: "mk-check-label" }, c.label),
              h("span", { className: "mk-check-detail" }, c.detail)),
            c.path ? h("div", { className: "mk-path" }, c.path) : null)))));

        const disabled = saving || loading;
        const saveStatus = error || notice || (dirty ? "有改动尚未保存。" : "");
        const toneClass = error ? " bad" : noticeTone ? " " + noticeTone : "";
        children.push(h(Section, { title: "常用设置", key: "settings", extra: "保存后插件会自动重启以应用新设置" },
          h("div", { className: "mk-grid" },
            h(Field, { label: "时区", hint: "IANA 时区名，例如 America/Toronto、Asia/Shanghai。" },
              h("input", { className: "mk-input", type: "text", value: draft ? draft.timezone : "", spellCheck: false, disabled, onChange: onField("timezone") })),
            h(Field, { label: "每日整理时间（24 小时制）", hint: "按上面的时区，默认 23:30。" },
              h("div", { className: "mk-time-row" },
                h("input", { className: "mk-input mk-num", type: "number", min: 0, max: 23, step: 1, value: draft ? draft.hour : "", disabled, "aria-label": "小时", onChange: onField("hour") }),
                h("span", { className: "mk-colon" }, ":"),
                h("input", { className: "mk-input mk-num", type: "number", min: 0, max: 59, step: 1, value: draft ? draft.minute : "", disabled, "aria-label": "分钟", onChange: onField("minute") }))),
            h(Field, { label: "扫描窗口（小时）", hint: "定时任务扫描最近这么多小时的会话文本，1–720 的整数，默认 24。" },
              h("input", { className: "mk-input mk-num", type: "number", min: 1, max: 720, step: 1, value: draft ? draft.scanHours : "", disabled, onChange: onField("scanHours") })),
            h(Field, { label: "白天暂存注入上限（字符）", hint: "每个会话注入多少当日粗稿，0–200000 的整数，默认 3200；0 = 关闭注入。" },
              h("input", { className: "mk-input mk-num", type: "number", min: 0, max: 200000, step: 100, value: draft ? draft.dailyInjectMaxChars : "", disabled, onChange: onField("dailyInjectMaxChars") }))),
          h("p", { className: "mk-hint mk-para" }, "其余高级项（脚本路径、会话标题、重试次数等）仍在 profile 配置里改；这里只动上面五项。"),
          h("div", { className: "mk-save-bar" },
            h("span", { className: "mk-save-status" + toneClass, role: "status" }, saveStatus),
            h("div", { className: "mk-actions" },
              h("button", { className: "mk-btn", type: "button", disabled: disabled || !dirty, onClick: resetDraft }, "还原"),
              h("button", { className: "mk-btn primary", type: "button", disabled: disabled || !dirty, onClick: save }, saving ? "保存中…" : "保存设置")))));
      }

      return h("div", { "data-dsh-memory-keeper": "", className: "mk-root" }, children);
    }

    function BundleConfig(props) {
      return props && props.view === "page" ? h(SettingsTab) : null;
    }

    function apply(ctx) {
      ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
        name: "plugins.bundle.config",
        key: "dsh-memory-keeper",
      }, BundleConfig));
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    return module.exports;
  },
});

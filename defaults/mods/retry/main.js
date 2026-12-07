// Finch: retries an agent that stopped on a provider error.
//
// When an agent leaves "working", this reads the end of its screen. A transient
// provider error (API error, overload, 5xx, a dropped connection) is retried a
// minute later; a usage limit with a reset time waits until then. A retry sends
// one message to the agent (hc send). At most shared("finch.retry.max") tries in a
// row per agent (Settings › Mods, default 3); any new work (the agent working again)
// resets the count and cancels a pending retry.
//
// While a retry waits, and for STOP_SHOWN after it was sent, a red Stop button floats
// in the corner: it cancels the retry, interrupts a retry already sent, and keeps
// this agent from being retried until it works again on its own.
// Runs as a floating block; Settings > Mods turns it off.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, hc, notify, shared, setShared, checking, run, finch, theme } from "finch";
import { diagnose } from "./rules.js";
// Finch: Settings › Alerts › Windows in the corner, and sessions muted from their menu.
const cornerOn = (key) => shared(`finch.corner.${key}`) !== false;
const muted = (address) => Boolean(address && (shared("finch.alerts.muted") ?? {})[address]);

const CHECK_MS = 5000;
const DELAY_MS = 60 * 1000;
const STOP_SHOWN = 15 * 1000;
const MESSAGE = "Continue from where you stopped.";
const MESSAGE_RU = "Продолжай с того места, где остановился.";

// How many tries in a row (Settings › Mods › Auto-retry), 1 to 10.
export const maxTries = () => Math.min(10, Math.max(1, Math.round(Number(shared("finch.retry.max") ?? 3)) || 3));

export default class Retry extends View {
  init(_props, cx) {
    this.last = {}; // address → last status seen
    this.plan = {}; // address → { at, kind, tries, sent, stopped }
    this.beat = 0;
    if (checking()) return;
    // Every second while a Stop button shows (its countdown), else every CHECK_MS.
    cx.timer.every(1000, (cx) => {
      this.beat++;
      const showing = this.shown().length > 0;
      if (showing || this.beat % (CHECK_MS / 1000) === 0) this.tick(cx);
      if (showing || this.wasShowing) cx.notify();
      this.wasShowing = showing;
    });
  }

  on() {
    return (shared("finch.mods") ?? {}).retry !== false;
  }

  // Finch: agents started over the limit wait in shared("finch.queue"); one starts
  // whenever fewer than shared("finch.limit") agents are working (0: no limit).
  drain() {
    const queue = shared("finch.queue") ?? [];
    if (!queue.length) return;
    const limit = Number(shared("finch.limit") ?? 0);
    const working = agents().filter((a) => a.status === "working").length;
    if (limit > 0 && working >= limit) return;
    const [next, ...rest] = queue;
    setShared("finch.queue", rest);
    run("tab.new", next.args);
    notify({ title: `Started from the queue: ${next.name}`, level: "info" });
  }

  tick(cx) {
    this.drain();
    if (!this.on()) { this.plan = {}; return; }
    const now = Date.now();
    for (const a of agents()) {
      const was = this.last[a.address];
      this.last[a.address] = a.status;
      const p = this.plan[a.address];
      if (a.status === "working") {
        // Working again on its own (not right after our retry): stops and streaks reset.
        if (p?.sent && now - p.sent < STOP_SHOWN) continue;
        if (p?.at || p?.stopped) this.plan[a.address] = { tries: p.stopped ? 0 : p.tries };
        continue;
      }
      if (was === "working" && !p?.stopped) this.check(a, cx);
      if (p?.at && now >= p.at) this.retry(a, p, cx);
    }
  }

  check(a, cx) {
    cx.spawn(async (cx) => {
      const r = await hc(["read", a.address, "--lines", "40"]).catch(() => null);
      const found = diagnose(r?.stdout ?? "");
      const p = this.plan[a.address] ?? { tries: 0 };
      if (p.stopped) return;
      if (!found) { this.plan[a.address] = { tries: 0 }; return; }
      if (p.tries >= maxTries()) {
        notify({ title: `${a.title || a.address}: still failing`, body: `Auto-retry stopped after ${maxTries()} tries. Check the agent.`, level: "error" });
        return;
      }
      const at = found.kind === "limit" ? found.at : Date.now() + DELAY_MS;
      if (!at) return; // a limit with no reset time: nothing sensible to wait for
      this.plan[a.address] = { at, kind: found.kind, tries: p.tries, name: a.title || a.space_name || a.address };
      cx.notify();
    });
  }

  retry(a, p, cx) {
    this.plan[a.address] = { tries: p.tries + 1, sent: Date.now(), name: p.name };
    const ru = finch()?.language === "ru";
    cx.spawn(async () => {
      await hc(["send", a.address, ru ? MESSAGE_RU : MESSAGE]).catch(() => null);
    });
  }

  // The person stopped it: nothing more is sent, and a retry already sent is interrupted.
  stop(address, cx) {
    const p = this.plan[address] ?? {};
    const sent = p.sent && Date.now() - p.sent < STOP_SHOWN;
    this.plan[address] = { tries: p.tries ?? 0, stopped: true };
    if (sent) hc(["interrupt", address]).catch(() => null);
    notify({ title: "Auto-retry stopped", body: sent ? "The retry was interrupted." : "Nothing will be sent.", level: "info", timeout: 4000 });
    cx.notify();
  }

  // What the Stop buttons are for: retries waiting, and retries sent a moment ago.
  shown() {
    const now = Date.now();
    return Object.entries(this.plan).filter(([, p]) => !p.stopped && (p.at || (p.sent && now - p.sent < STOP_SHOWN)));
  }

  render() {
    const list = cornerOn("retry") ? this.shown().filter(([address]) => !muted(address)) : [];
    if (!list.length) return div();
    const t = theme();
    const now = Date.now();
    return v_flex().gap(6).p(8).children(list.map(([address, p]) => {
      const left = p.at ? Math.max(0, Math.round((p.at - now) / 1000)) : 0;
      const what = p.at
        ? (left > 120 ? `Auto-retry at ${new Date(p.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : `Auto-retry in ${left} s`)
        : "Auto-retry sent";
      return h_flex().id(`retry-${address}`).gap(10).items_center().max_w(360)
        .child(v_flex().flex_1().min_w(0)
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(what))
          .child(div().truncate().text_size(11.5).text_color(t.dim).child(`${p.name ?? address} · ${p.tries + (p.at ? 1 : 0)}/${maxTries()}`)))
        .child(div().id(`retry-stop-${address}`).flex_none().px(12).py(6).rounded(6).bg(t.blocked).text_color("#ffffff")
          .text_size(12.5).font_semibold().cursor_pointer().hover((s) => s.opacity(0.85))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.stop(address, cx))
          .child("Stop"));
    }));
  }
}

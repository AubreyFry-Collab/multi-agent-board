// Local Wrangler entry for the wakes that a zone keeps: a clock that can stand still, reports that get lost or
// wait, boards that hang, and what each board would say right now.
import worker, { ProjectBoard as Board, ProjectRegistry as Registry } from "../src/index.ts";

// The Worker and all objects share one isolate, so they share this clock. Only alarms follow the real one.
const real = Date.now;
let clock = null;
Date.now = () => clock ?? real();

export class ProjectRegistry extends Registry {
  lost = 0;
  swallowed = 0;
  held = null;
  old = false;
  // The version before 1.9.0 drops what it doesn't know of a report, and tells the board nothing about it.
  plain = false;
  beforeVersions(on) { this.plain = on; }
  report(...args) {
    if (this.plain) delete args[2].version;
    if (this.lost > 0) {
      this.lost--;
      throw new Error("private detail");
    }
    // It confirms the report, but forgets it.
    if (this.swallowed > 0) return void this.swallowed--;
    // A much older board reports only its overview.
    if (this.old) return super.report(...args.slice(0, 3));
    return this.held ? new Promise(done => this.held.push({ args, done })) : super.report(...args);
  }

  lose(count) { this.lost = count; }
  swallow(count) { this.swallowed = count; }
  oldVersion(on) { this.old = on; }
  hold() { this.held = []; }
  waiting() { return this.held.map(({ args }) => args[1].revision); }
  // The oldest waiting report comes in now, also if its board has given up on it.
  deliver() {
    const { args, done } = this.held.shift();
    super.report(...args);
    done();
    return args[1].revision;
  }
  // The waiting reports never come in, and their boards don't hear of it.
  vanish() { this.held = null; }
  letGo() {
    while (this.held.length) this.deliver();
    this.held = null;
  }

  exec(text) { this.ctx.storage.sql.exec(text); }
  rows() {
    return this.ctx.storage.sql.exec("SELECT * FROM projects ORDER BY project_id").toArray()
      .map(row => ({ ...row, wakes: JSON.parse(row.wakes), wakes_check: JSON.parse(row.wakes_check) }));
  }

  // With ask, the next poll has to ask every board, as if nothing was kept. The Worker itself never does that.
  asking = false;
  activeBoards() {
    const boards = super.activeBoards().map(({ version, ...board }) => this.plain ? board : { ...board, version });
    return this.asking ? boards.map(board => ({ ...board, wakes: null })) : boards;
  }
  poll(ask = false) {
    this.asking = ask;
    try { return super.poll(); } finally { this.asking = false; }
  }

  // One poll, and right after it what every board says itself. asked counts the boards that the poll had to ask.
  async both(ask) {
    const boards = this.activeBoards().map(({ board_name }) => this.env.BOARD.getByName(board_name));
    for (const board of boards) await board.count();
    const poll = await this.poll(ask);
    let asked = 0;
    for (const board of boards) asked += await board.count();
    return { poll, asked, truth: await Promise.all(boards.map(board => board.truth())) };
  }
}

export class ProjectBoard extends Board {
  asked = 0;
  mode = null;
  old = false;
  waiting = null;
  count() {
    const { asked } = this;
    this.asked = 0;
    return asked;
  }

  // The next question waits "before" the board looks or "after" it. Or every question hangs, fails or gets a wrong
  // answer. old is the answer of a much older board, which only has the three lists.
  be(mode, old = false) {
    this.mode = mode;
    this.old = old;
  }

  async pending(...args) {
    this.asked++;
    const { mode } = this;
    if (mode === "hangs") return new Promise(() => {});
    if (mode === "broken") throw new Error("private detail");
    if (mode === "before") await this.gate();
    const answer = super.pending(...args);
    if (mode === "after") await this.gate();
    if (mode === "wrong") return { ...answer, targeted: [{ ...answer.targeted[0], project_id: "other" }] };
    const { targeted, open_grab_offers, escalations } = answer;
    return this.old ? { targeted, open_grab_offers, escalations } : answer;
  }
  gate() {
    this.mode = null;
    return new Promise(go => { this.waiting = go; });
  }
  isWaiting() { return !!this.waiting; }
  goOn() {
    this.waiting();
    this.waiting = null;
  }

  // An archive that takes a while.
  archive() {
    if (!this.slow) return super.archive();
    return new Promise(done => { this.finish = () => done(super.archive()); });
  }
  archiveSlowly() { this.slow = true; }
  isArchiving() { return !!this.finish; }
  finishArchive() { this.finish(); }

  // The version before guests: it has no door with their name, and shows a bot with a seat everything.
  beforeGuests(on) { this.noGuests = on; }
  guest(...args) {
    if (this.noGuests) throw new TypeError('The RPC receiver does not implement the method "guest".');
    return super.guest(...args);
  }
  bot(name, call, args) { return this.noGuests && this.registered(name) ? this[call](...args) : super.bot(name, call, args); }

  // The version before 1.9.0 doesn't say who it is, and isn't interested in who wrote the last report.
  beforeVersions(on) { this.plain = on; }
  overview() {
    const { version, ...overview } = super.overview();
    return this.plain ? overview : { version, ...overview };
  }
  checkReport(reported) { super.checkReport(this.plain ? { ...reported, version: undefined } : reported); }

  truth() { return this.wakes(); }
  exec(text) { this.ctx.storage.sql.exec(text); }
  alarmAt() { return this.ctx.storage.getAlarm(); }
  runAlarm() { return this.alarm(); }
  restart() { this.ctx.abort("restart"); }
  async settle() {
    while (this.reporting) await scheduler.wait(5);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== "/control") return worker.fetch(request, env, ctx);
    const { board, method, args } = await request.json();
    if (method === "clock") return Response.json(clock = args[0]);
    const registry = env.REGISTRY.getByName("registry");
    const name = board && (board.includes(":") ? board : (await registry.lookup(board)).board_name);
    try {
      return Response.json(await (board ? env.BOARD.getByName(name) : registry)[method](...args) ?? null);
    } catch (error) {
      if (method !== "restart") throw error;
      return Response.json(null);
    }
  },
};

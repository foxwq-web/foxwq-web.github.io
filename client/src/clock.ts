import type { Clock, SessionState } from "./state";
import type { Board } from "./board.ts";

export function recordedClocks(board: Board, move: number, includeInitialTime = true): Record<string, Clock> {
  const control = board.timeControl;
  const clocks: Record<string, Clock> = {};
  if (control && includeInitialTime) {
    for (const color of [1, 2]) clocks[color] = {
      main: control.main, periods: control.periods, byoyomi: control.byoyomi,
      periodLength: control.byoyomi, at: 0,
    };
  }
  for (let index = 0; index < Math.min(move, board.moves.length); index++) {
    const timing = board.moveTimings[index];
    if (!timing) continue;
    const color = board.moves[index][0];
    const overtime = timing.periods !== undefined;
    clocks[color] = {
      main: overtime ? 0 : timing.remaining,
      periods: timing.periods ?? control?.periods ?? 0,
      byoyomi: overtime ? timing.remaining : control?.byoyomi ?? 0,
      periodLength: control?.byoyomi,
      at: 0,
    };
  }
  return clocks;
}
export function clockInputValue(seconds: number): string {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, "0"))
    .join(":");
}


// Fox's 006e7060 rounds elapsed milliseconds to the nearest second. Its own
// clock tick (006e7cd0) spends a period only after seconds become negative;
// the opponent tick (006e7fd0) waits at zero for the next server update.
export function clockReading(clock: Clock, elapsed = 0, periodLength = 60, own = true) {
  const ticks = Math.floor(Math.max(0, elapsed) + 0.5);
  const main = Math.max(0, clock.main - ticks);
  if (main > 0)
    return {
      main,
      periods: clock.periods,
      seconds: clock.byoyomi,
      overtime: false,
    };
  const length = clock.periodLength || periodLength;
  let periods = clock.periods;
  let seconds = clock.byoyomi - Math.max(0, ticks - clock.main);
  if (own && seconds < 0 && periods > 0) {
    periods--;
    // The native tick spends at most one period and resets its anchor to now.
    // Session.tickClock persists that reset before the next display/audio tick.
    seconds = periods ? length : 0;
  }
  seconds = periods ? Math.max(0, seconds) : 0;
  return { main: 0, periods, seconds, overtime: true };
}

export function storeClockReading(clock: Clock, reading: ReturnType<typeof clockReading>, at = clock.at) {
  if (reading.periods !== clock.periods && clock.confirmedPeriods === undefined) clock.confirmedPeriods = clock.periods;
  Object.assign(clock, { main: reading.main, periods: reading.periods, byoyomi: reading.seconds, at });
}

interface PlayerAnnouncements {
  periods: number | null;
  sawMain: boolean;
  byoyomiAnnounced: boolean;
}

export class ByoyomiAnnouncements {
  play: (name: string) => void;
  game: string | null = null;
  private archiveId?: string;
  turn: string | null = null;
  said = new Set<string>();
  players = new Map<number, PlayerAnnouncements>();
  constructor(play: (name: string) => void) {
    this.play = play;
    this.reset();
  }
  reset() {
    this.game = null;
    this.archiveId = undefined;
    this.turn = null;
    this.said = new Set<string>();
    this.players.clear();
  }
  update(state: SessionState, time = Date.now() / 1000) {
    if (state.phase === "reconnecting" || state.phase === "resuming") {
      this.turn = null;
      return;
    }
    if (state.phase !== "playing") {
      this.reset();
      return;
    }
    const game = `${state.gameId ?? ""}:${state.color}`;
    if (game !== this.game || (this.archiveId && state.archiveId && this.archiveId !== state.archiveId)) {
      this.reset();
      this.game = game;
    }
    this.archiveId = state.archiveId ?? this.archiveId;
    const active = !state.paused && !state.pending && !state.counting && !state.confirmation &&
      !(state.turn === 3 - state.color && state.opponentDisconnectDeadline != null);
    const periodVoices: number[] = [];
    let current: {
      reading: ReturnType<typeof clockReading>;
      player: PlayerAnnouncements;
    } | undefined;
    for (const color of [1, 2]) {
      const clock = state.clocks[color];
      if (!clock) continue;
      let player = this.players.get(color);
      if (!player) {
        player = { periods: null, sawMain: false, byoyomiAnnounced: false };
        this.players.set(color, player);
      }
      const reading = clockReading(clock,
        active && state.turn === color ? Math.max(0, time - clock.at) : 0,
        60, color === state.color);
      const confirmedPeriods = clock.confirmedPeriods === undefined ? clock.periods : clock.confirmedPeriods;
      if (confirmedPeriods !== null) {
        if (player.periods !== null && player.periods !== confirmedPeriods && (confirmedPeriods === 1 || confirmedPeriods === 2))
          periodVoices.push(confirmedPeriods);
        player.periods = confirmedPeriods;
      }
      player.sawMain ||= !reading.overtime;
      if (state.turn === color) current = { reading, player };
    }
    if (!active || !current) {
      this.turn = null;
      for (const periods of periodVoices) this.play(`periods-${periods}`);
      return;
    }
    const { reading, player } = current;
    const turn = `${state.moves}:${state.turn}`;
    if (turn !== this.turn) {
      this.said.clear();
      this.turn = turn;
    }
    if (
      reading.overtime &&
      reading.periods > 0 &&
      player.sawMain &&
      !player.byoyomiAnnounced
    ) {
      player.byoyomiAnnounced = true;
      this.play("byoyomi-start");
    }
    for (const periods of periodVoices) this.play(`periods-${periods}`);
    if (reading.overtime && reading.seconds >= 1 && reading.seconds <= 9) {
      const key = `${reading.periods}:${reading.seconds}`;
      if (!this.said.has(key)) {
        this.said.add(key);
        this.play(`count-${reading.seconds}`);
      }
    }
  }
}

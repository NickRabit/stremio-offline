interface GateState {
  tail: Promise<void>;
  epoch: number;
  running?: {
    controller: AbortController;
    done: Promise<void>;
  };
}

export class LifecycleGate {
  private readonly accounts = new Map<string, GateState>();

  private state(userId: string): GateState {
    let state = this.accounts.get(userId);
    if (!state) {
      state = { tail: Promise.resolve(), epoch: 0 };
      this.accounts.set(userId, state);
    }
    return state;
  }

  run<T>(userId: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const state = this.state(userId);
    const controller = new AbortController();
    const epoch = state.epoch;
    let done!: Promise<void>;
    const result = state.tail.then(async () => {
      // A cancel issued while this task was still queued applies to it as well.
      if (state.epoch !== epoch) controller.abort();
      state.running = { controller, done };
      try {
        return await task(controller.signal);
      } finally {
        if (state.running?.controller === controller) delete state.running;
      }
    });
    done = result.then(() => undefined, () => undefined);
    state.tail = done;
    return result;
  }

  generation(userId: string): number {
    return this.state(userId).epoch;
  }

  async cancel(userId: string): Promise<void> {
    const state = this.state(userId);
    state.epoch += 1;
    const running = state.running;
    if (!running) {
      await state.tail;
      return;
    }
    running.controller.abort();
    await running.done;
  }
}

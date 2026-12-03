export function createNavigationGate() {
  let ready = false;
  const pending: Array<() => void> = [];

  return {
    run(navigate: () => void) {
      if (ready) navigate();
      else pending.push(navigate);
    },
    setReady(value: boolean) {
      ready = value;
      if (ready) {
        for (const navigate of pending.splice(0)) navigate();
      }
    },
  };
}

export const navigationGate = createNavigationGate();

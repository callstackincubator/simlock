// why: a module still loading several event-loop turns after its `import()` began, the way a
// command's lazily loaded module is on a busy machine; `advance-until.test.ts` imports it.
for (let turn = 0; turn < 5; turn += 1) {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export const loaded = true;

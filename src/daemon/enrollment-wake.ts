import type { DispatcherOptions } from "./dispatcher.js";

type Enrollment = NonNullable<DispatcherOptions["enrollment"]>;

/**
 * why: At the composition root because the core cannot reach leasing: the wake is leasing's port, which
 * only the daemon holds.
 */
export function wakingQueueAfter(enrollment: Enrollment, wake: () => void): Enrollment {
  return {
    add: async (platform, id, options) => {
      const added =
        options === undefined
          ? await enrollment.add(platform, id)
          : await enrollment.add(platform, id, options);
      wake();
      return added;
    },
    setTags: async (id, tags) => {
      const tagged = await enrollment.setTags(id, tags);
      wake();
      return tagged;
    },
    attached: () => enrollment.attached(),
    remove: async (id) => {
      const removed = await enrollment.remove(id);
      wake();
      return removed;
    },
  };
}

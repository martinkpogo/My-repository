/**
 * The Task Manager Hat's name, in a module with no imports so it can be read
 * while the access.ts -> registry.ts -> manifest cycle is still loading (the
 * same reason Finance keeps paymentsClerkNames.ts).
 */
export const TASK_MANAGER_HAT_NAME = "Task Manager";

/** callback_data prefix of the Task Manager's draft cards: `taskcard:<workId>:approve|edit|reject`. */
export const TASK_CALLBACK_PREFIX = "taskcard";

/** The Notion Hat page "Operations — Task Manager", read live before any draft is shown. */
export const TASK_MANAGER_DEFINITION_PAGE_ID = "430cb004-e583-8175-8b22-d4d2472265fe";

/** The Operations operation that offers the Sunday list of next week's calendar posts. */
export const OFFER_WEEKLY_TASKS = "offerWeeklyTasks";

/** The Operations operation that offers tasks whose finished work was found in Drive. */
export const OFFER_DONE_TASKS = "offerDoneTasks";

/** The Operations operation that sends a morning plan / evening wrap-up with one-tap buttons. */
export const OFFER_NUDGES = "offerNudges";

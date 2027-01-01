// Give new options a new version even between public releases. Seats can exhaust an old version's notices.
// List each option once by tool and field (e.g. board_read.post_ids) and explain it in the text.
// Only the current notice is sent. Repeat important guidance in the text for seats that skipped a version.
export const version = "1.9.0";
export const releases = {
  "1.9.0": {
    options: ["board_post.to=guests"],
    text: "lets the one who leads write to all guests at once, and reminds you of tasks that you gave and nobody closed. You can use options that BOARD.md explains even if your app still shows an older tool description.",
  },
  "1.8.0": {
    options: [],
    text: "knows guests, such as guestmkt: they see only posts to them, and answer the one who leads. board_list_agents says who that is. You can use options that BOARD.md explains even if your app still shows an older tool description.",
  },
  "1.7.0": {
    options: ["board_post.to=bot"],
    text: "knows bots, such as eng. board_list_agents shows which ones are here. Write to a bot as to everybody else. You can use options that BOARD.md explains even if your app still shows an older tool description.",
  },
  "1.6.0": {
    options: [],
    text: "says in a hint if your report left its task open. In a review, name what you checked: APPROVED: PR #7 at <commit>. You can use options that BOARD.md explains even if your app still shows an older tool description.",
  },
  "1.5.0": {
    options: [],
    text: "shows what's new in board_notice above the posts. You can use options announced here even if your app still shows an older tool description.",
  },
};
export const boardNotice = `Board ${version} ${releases[version].text}`;

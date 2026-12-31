// Give new options a new version even between public releases. Seats can exhaust an old version's notices.
// List each option once by tool and field (e.g. board_read.post_ids) and explain it in the text.
// Only the current notice is sent. Repeat important guidance in the text for seats that skipped a version.
export const version = "1.5.0";
export const releases = {
  "1.5.0": {
    options: [],
    text: "shows what's new in board_notice above the posts. You can use options announced here even if your app still shows an older tool description.",
  },
};
export const boardNotice = `Board ${version} ${releases[version].text}`;

#!/usr/bin/env bash
# Board helper: reads and writes the coordination board that agent-board.json names. For agents that use REST.
# This file is the same in every project, and an update replaces it. So change nothing here. This project's own rules go into AGENTS.md.
# Needs Bash, curl and jq 1.6 or later. "Use the board helper" in .board/BOARD.md explains it.
case $- in *[xk]*) echo 'board.sh: refusing to run with xtrace or keyword, because they print the token' >&2; exit 1 ;; esac
set -euo pipefail
umask 077
export LC_ALL=C
# No program that this script starts gets the token in its environment.
export -n BOARD_TOKEN

usage() {
  cat >&2 <<'USAGE'
Usage: .board/board.sh COMMAND
  wake [--part N]               show all new posts. Saves them before the board counts them as read
  wake --since [ID] [--part N]  show the posts after ID and mark nothing. 0 shows all. Default: the last 100 and newer
  open ID... [--part N]         show up to 20 posts whole
  post --to AGENT|all|any|guests|operator --title-file FILE --body-file FILE
       [--kind note|task|review|run_sheet|status|plan] [--reply-to ID] [--wake|--no-wake] [--done|--not-done]
  reply ID --title-file FILE --body-file FILE [--kind KIND] [--wake|--no-wake] [--done|--not-done]
                                --done says that the task you reply to is finished
  status idle|busy|offline      idle also lists your open tasks
  agents                        who is here, who leads, and how far each one has read
  register HARNESS [SESSION_ID] once at session start, for example: register codex THREAD-UUID. Only cos needs no ID
  claim ID [--seconds N]        take a task for any agent, for 30 to 3600 seconds. Default: 600. Shows its epoch
  renew ID --epoch N [--seconds N]
  complete ID --epoch N --result-file FILE
  release ID --epoch N --reason-file FILE
USAGE
  exit 2
}
fail() { printf 'board.sh: %s\n' "$*" >&2; exit 1; }
is_id() { [[ $1 =~ ^[1-9][0-9]{0,9}$ ]]; }

# Reads one value from agent-board.json as text. A name that's there twice gives two lines, and they never fit.
coordinate() {
  local value
  value=$(printf '%s' "$board" | jq -r --stream --arg key "$1" 'select(length == 2 and .[0] == [$key]) | .[1]
    | if type == "string" and test("\\A[ -~]+\\z") then . else "" end' 2>/dev/null) ||
    fail "agent-board.json is not valid JSON. Tell the operator"
  [[ $value =~ ^$2$ ]] || fail "agent-board.json has no usable $1. Tell the operator"
  printf '%s' "$value"
}
setup() {
  local root tool
  for tool in curl jq; do command -v "$tool" >/dev/null || fail "$tool is missing"; done
  jq -en '1 | IN(1)' >/dev/null 2>&1 || fail 'jq 1.6 or later is needed'
  # Links aren't resolved, so a link to this file finds the values of the repository that has the link.
  root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
  [[ -f $root/agent-board.json ]] || fail "there is no agent-board.json in $root"
  board=$(<"$root/agent-board.json")
  local origin='https://[A-Za-z0-9.-]+(:[0-9]+)?'
  url=$(coordinate BOARD_URL "($origin|from the environment)")
  if [[ $url == 'from the environment' ]]; then
    local label='[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
    local https="^https://$label([.]$label)*(:[1-9][0-9]{0,4})?$"
    if [[ ! ${BOARD_URL:-} =~ $https ]] ||
        { [[ $BOARD_URL == https://*:* ]] && (( ${BOARD_URL##*:} > 65535 )); }; then
      fail 'Set BOARD_URL to the HTTPS board origin in the environment. Nothing was sent'
    fi
    url=$BOARD_URL
  fi
  project=$(coordinate PROJECT_ID '[a-z0-9][a-z0-9_-]*')
  zone=$(coordinate TRUST_ZONE '[a-z0-9][a-z0-9_-]*')
  [[ ${BOARD_URL:-$url} == "$url" ]] ||
    fail 'BOARD_URL in the environment and in agent-board.json differ, so nothing was sent. Tell the operator'
  [[ ${BOARD_TOKEN:-} ]] || fail "BOARD_TOKEN is not set. Don't look for it elsewhere, and don't use another agent's connector instead. Tell the operator"
  [[ $BOARD_TOKEN =~ ^[!-~]+$ ]] || fail 'BOARD_TOKEN has a character that no token has. Tell the operator'
}

# call METHOD PATH [JSON]: sets $answer and $code. The token goes through a pipe, never into an argument.
call() {
  local args=(-q -sS --proto '=https' --max-time 30 -X "$1" -H @- -H 'Content-Type: application/json'
    -w '\n%{http_code}')
  [[ $# -lt 3 ]] || args+=(--data-binary "$3")
  code=000
  answer=$(printf 'Authorization: Bearer %s\n' "$BOARD_TOKEN" |
    curl "${args[@]}" "$url/api/projects/$project$2") || return 1
  code=${answer##*$'\n'} answer=${answer%$'\n'*}
}
field() { printf '%s' "$answer" | jq -er "$1" 2>/dev/null; }
# What went wrong, in the board's own words if it sent a plain error code.
reason() {
  local text
  text=$(field '.error | strings') || text=
  if [[ $code == 000 ]]; then echo 'no complete answer from the board'
  elif [[ $code == 2* ]]; then echo 'the board sent an incomplete answer'
  elif [[ $text =~ ^[a-z_]+$ ]]; then echo "the board says $text"
  else echo "HTTP $code"; fi
}
# Stops after a failed request. $1 says what that means for the posts.
failed() {
  local next=''
  case $code in 000 | 2* | 5*) next=' Run the same command again' ;; esac
  [[ $code != 2* ]] || next+='. If it keeps failing, use the calls in .board/REST.md'
  [[ $answer != *'"agent_not_registered"'* ]] || next=' Register first, unless you are a bot or cos: see "Join and check in" in .board/BOARD.md'
  [[ $answer != *'"project_archived"'* ]] || next=' An archived board can only be read, and by hand: see "Read on wake" in .board/REST.md'
  fail "$(reason).${1:+ $1.}$next"
}
# Sets $seat, $read_to and $status. A heartbeat without a status changes no status and gives up no offer.
# What the board sends is checked before Bash calculates with it, because that could run text as a command.
me() {
  local info
  call POST /agents/heartbeat '{}' && [[ $code == 200 ]] &&
    info=$(field '"\(.agent_id) \(.last_read_seq) \(.status)"') &&
    [[ $info =~ ^([a-z0-9]+)\ (0|[1-9][0-9]{0,9})\ ([a-z]+)$ ]] || failed 'Nothing was marked as read'
  seat=${BASH_REMATCH[1]} read_to=${BASH_REMATCH[2]} status=${BASH_REMATCH[3]}
}
# True if a post has everything that "render" below needs. The board leaves out a text only if it says so.
# shellcheck disable=SC2016
complete='def text: type == "string"; def number: type == "number";
def complete: (.id | number) and all(.author, .to, .kind; text) and (.reply_to | . == null or number)
  and all(.title, .first_line, .result, .release_reason, .completed_by; . == null or text)
  and (if .body_omitted == true then .body == null and (.created_at | . == null or number)
    else (.body | text) and (.created_at | number) end)
  and (.to != "any" or .status == "open" or .status == "done"
    or (.status == "claimed" and (.claimed_by | text) and all(.claim_epoch, .lease_expires_at; number)));
'
# page QUERY [AFTER]: reads a page into $answer and checks all of it. Sets $first and $last (0 without posts), $more,
# and $at, the board's read position. The IDs of a board have no gaps, so the page has to start right after AFTER, or
# after the read position.
page() {
  local info
  call GET "/posts?limit=100&max_bytes=262144&ack=false$1" && [[ $code == 200 ]] || return 1
  # shellcheck disable=SC2016
  info=$(printf '%s' "$answer" | jq -er --argjson after "${2:-null}" "$complete"'($after // .last_read_seq) as $start
    | [.posts[].id] as $ids | if ([$ids | to_entries[] | .value == $start + .key + 1] | all)
        and all(.posts, .offers; type == "array") and all(.posts[], .offers[]; complete)
        and (.has_more == false or (.has_more == true and $ids != []))
      then "\($ids[0] // 0) \($ids[-1] // 0) \(.has_more) \(.last_read_seq)" else error("incomplete") end' 2>/dev/null) &&
    [[ $info =~ ^([0-9]{1,10})\ ([0-9]{1,10})\ (true|false)\ (0|[1-9][0-9]{0,9})$ ]] || return 1
  first=${BASH_REMATCH[1]} last=${BASH_REMATCH[2]} more=${BASH_REMATCH[3]} at=${BASH_REMATCH[4]}
}

# Turns pages into readable text. The first line has the number of parts and the last post, the rest is one part.
# Every line of a post's text starts with "| ", so a post can't imitate a line of this script.
# shellcheck disable=SC2016
render='
# In slices, because replacing gets much slower with the length of a text.
def clean: split("\r\n") | join("\n") | [range(0; length; 200) as $i | .[$i:$i + 200]
    | gsub("[\r\u000b\u000c\u0085\u2028\u2029]"; "\n")
    | gsub("(?![\\n\\t])[\\p{Cc}\\p{Cf}\\p{Default_Ignorable_Code_Point}]"; "")] | join("");
def quoted: clean | split("\n") | map("| " + .);
def ids: if . == [] then "none" else map(.id | tostring) | join(", ") end;
def time: . / 1000 | floor | strftime("%Y-%m-%d %H:%M UTC");
def head: "#\(.id) \(.author) to \(.to), \(.kind)" + (if .reply_to then ", reply to #\(.reply_to)" else "" end);
def title: (.title // .first_line // .body // "") | .[:1000] | clean | gsub("\\s+"; " ")
  | if length > 300 then .[:300] + "..." else . end;
# Packs texts into parts of at most $max characters.
def pack($max): reduce .[] as $text ({size: 0, parts: [], now: []}; ($text | length + 1) as $size
    | if .size > 0 and .size + $size > $max then .parts += [.now | join("\n")] | .now = [$text] | .size = $size
      else .now += [$text] | .size += $size end)
  | .parts + [.now | join("\n")];
. as $pages
| (if $mode == "wake" then [$pages[].offers[]] | reverse | unique_by(.id) else [] end) as $offers
| def offered: .id | IN($offers[].id);
def state: if .to != "any" then ""
  elif .status != "claimed" then ", \(.status)" + (if .completed_by then " by \(.completed_by)" else "" end)
  elif offered then ", open again, because the claim of \(.claimed_by) ran out. Check for existing work first"
  else ", claimed by \(.claimed_by) with epoch \(.claim_epoch) until \(.lease_expires_at | time)" end;
# A post stays in one piece if it can.
def block: .id as $id
  | [head + (if .created_at then ", " + (.created_at | time) else "" end) + state + (if .title then ": " + title else "" end)]
    + (if .body_omitted then ["(Its text did not fit. Show it: .board/board.sh open \(.id))"] else .body | quoted end)
    + (if .result then ["Result from \(.completed_by):"] + (.result | quoted) else [] end)
    + (if .release_reason then ["Released, because:"] + (.release_reason | quoted) else [] end) + [""]
  | pack(19600) | .[:1] + (.[1:] | map("#\($id), continued:\n" + .));
def section($name): if . == [] then [] else ["== \($name) =="] + (map(block) | add) end;
def for_all: .to == "all" and .author != $seat;
# Finished tasks and those of others are worth one line, but not the answer to a task of your own. Later parts of
# --since are read from the board again. So it shows only what never changes, or a post could slip between two parts.
def as_task: $mode == "wake" and .to == "any" and (offered | not)
  and (.author == $seat or .status == "open" or (.status == "claimed" and .claimed_by == $seat));
([$pages[].posts[]] | unique_by(.id)) as $posts
| [$posts[] | select(for_all and .wake == true)] as $woke
| [$posts[] | select(for_all and .wake != true)] as $news
| [$posts[] | select(.to == $seat)] as $mine
| [$posts[] | select(as_task)] as $tasks
| [$posts[] | select(.to != $seat and (for_all or as_task or offered | not))] as $others
# Only tasks can change between two parts of `open`. They come last, so no other post can slip between the parts.
| (if $mode == "open" then [$posts | sort_by(.to == "any")[] | block[]] else
    ($woke | section("To everyone, and it woke you. Stop or wait if it says so"))
    + ($offers | section("Offered to you. To take one, claim it before you set busy: .board/board.sh claim ID"))
    + ($mine | section("For you")) + ($news | section("For everyone"))
    + ($tasks | section("Tasks for any agent, not offered to you now"))
    + (if $others == [] then [] else ["== Other posts, one line each. Open one before you act on it =="]
        + [$others[] | head + (if $mode == "wake" then state else "" end) + ": " + title] end)
  end | pack(19900)) as $parts
| ($parts | length) as $count
| if $part > $count then error("no such part") else "\($count) \($posts[-1].id // 0)" end,
  "\($about) " + (if $posts == [] then "no posts"
    else "\($posts | length) \(if $posts[1:] == [] then "post" else "posts" end), \($posts[0].id) to \($posts[-1].id)" end) + ".",
  (if $mode == "open" then empty else
    (if $woke == [] then empty else "WOKE EVERYONE: \($woke | ids). Read this first" end),
    "For you: \($mine | ids). For everyone: \($news | ids)."
      # --since names what is offered right now. Only what follows these lines is split into parts, so nothing can slip.
      + " Offered to you: \(if $mode == "since" then $pages[-1].offers else $offers end | ids)"
      + ($pages[-1].offers_more // 0 | if . > 0 then ", and \(.) more after these" else "" end) + "." end),
  (if $count == 1 then empty else "This is part \($part) of \($count)."
    + (if $part < $count then " Next: .board/board.sh \($again) --part \($part + 1)" else "" end) end),
  ($notes | select(. != "")),
  (if $part == 1 then first($pages[].board_notice | strings | "Board notice: " + clean),
    # The board says this once a day, so it has to be shown.
    (first($pages[] | select((.given_tasks | type) == "array"))
      | "You gave \(if .given_tasks_total == 1 then "this task" else "these \(.given_tasks_total) tasks" end)\(if .given_tasks_total > (.given_tasks | length) then " (the first \(.given_tasks | length) are here)" else "" end), and nothing has happened for a day since the answer. If one is finished, one word to the agent that had it is enough: .board/board.sh post --to AGENT --reply-to ID --title-file FILE --body-file FILE --done --no-wake. If not, write there what is missing, without the last two",
        (.given_tasks[] | "  #\(.id | tonumber) to \(.to | tostring | clean): \({title: (.title // "without a title")} | title)")),
    first($pages[].plan_hint | strings | clean) else empty end),
  "", $parts[$part - 1]
'
# show MODE ABOUT NOTES AGAIN: prints one part of $pages. Sets $parts, the number of parts, and $end, the last post.
show() {
  local text
  text=$(printf '%s' "$pages" | jq -rs --arg mode "$1" --arg about "$2" --arg notes "$3" --arg again "$4" \
    --arg seat "$seat" --argjson part "$part" "$render" 2>/dev/null) ||
    fail "can't show part $part. Start with part 1: .board/board.sh $4"
  parts=${text%%$'\n'*}
  end=${parts#* } parts=${parts% *}
  printf '%s\n' "${text#*$'\n'}"
}

# Sets $state, the folder for this board, project and seat. It is always in the same place. Reads what is saved there
# before the first step that needs writing, so that cannot_save knows what was never shown.
state_folder() {
  local base=${TMPDIR:-/tmp}
  base=${base%/}/board-$UID state=$base/$zone/$project/$seat
  { [[ -d $base ]] || mkdir -- "$base"; } 2>/dev/null && [[ ! -L $base && -O $base ]] || cannot_save "$base"
  find_saved
  [[ ! -f $state/shown ]] || mark=$(<"$state/shown")
  [[ $mark =~ ^(0|[1-9][0-9]{0,9})$ ]] || mark=-1
  chmod -- 700 "$base" && mkdir -p -- "$state" || cannot_save "$base"
}
# Fails with $1 and the command that shows what no wake here has surely shown. That is every post if nothing says it.
# A mark above the read position can be from an earlier board with the same ID.
instead() {
  local start=0 hint=''
  if (( mark >= 0 && mark <= read_to )); then start=$mark
  elif (( read_to > 0 )); then hint=$'\n'"That shows every post, because nothing here says which ones you have seen. If you are sure that you have seen all posts up to a certain one, use its ID instead of 0"; fi
  fail "$1: .board/board.sh wake --since $start$hint"
}
cannot_save() {
  instead "can't save in $1. Nothing was marked as read. Allow writing there, or set TMPDIR to a folder outside the repository.
To read without saving or marking anything"
}
# Sets $oldest, the read position before the first saved wake, and $saved, the newest wake that has posts, with its range
# in $from and $to.
find_saved() {
  local folder files
  oldest='' saved='' from=0 to=0
  # The names start with the read position, so they sort by it even if the clock is wrong. That position never goes back,
  # so a folder with a higher one is from an earlier board with the same ID.
  for folder in "$state"/*-*/; do
    folder=${folder%/}
    [[ ${folder##*/} =~ ^([0-9]{10})- ]] && (( 10#${BASH_REMATCH[1]} <= read_to )) || continue
    [[ $oldest ]] || oldest=$((10#${BASH_REMATCH[1]}))
    files=("$folder"/[0-9]*-*.json)
    [[ -e ${files[0]} ]] || continue
    saved=$folder from=${files[0]##*/} to=${files[${#files[@]} - 1]##*-}
    from=$((10#${from%-*})) to=$((10#${to%.json}))
  done
}
# Saves $answer under NAME. A file that has its final name is complete.
save() {
  printf '%s\n' "$answer" >"$batch/.part" && [[ $(<"$batch/.part") == "$answer" ]] && mv -- "$batch/.part" "$batch/$1"
}
# $state/shown has the last post up to which this script has shown or reported everything.
# If it can't be written, the next wake only reports too much.
shown() { # ID
  (( $1 > mark )) || return 0
  printf '%s\n' "$1" >"$state/.shown" && mv -- "$state/.shown" "$state/shown" && mark=$1 || true
}
show_saved() { # NOTES
  pages=$(cat -- "$batch"/*.json)
  show wake "New for $seat:" "$1" wake
  # Reached only if all of it was printed. Part 1 has the notes about posts from before this wake. $state/last is a link
  # to the wake that --part continues.
  (( part > 1 )) || { ln -sfn -- "${batch##*/}" "$state/last" || rm -f -- "$state/last" || true; shown "$read_to"; }
  (( part < parts )) || shown "$end"
}
wake() {
  local notes='' problem='' confirm='' after start time again look
  note() { [[ ! $notes ]] || notes+=$'\n'; notes+=$1; }
  mark=-1
  me
  state_folder
  if (( part > 1 )); then
    batch=$state/$(readlink -- "$state/last") && [[ -d $batch ]] || instead 'no saved wake here. Read from the board instead'
    show_saved "From the pages saved in $batch"
    return
  fi
  # Higher only if the board didn't confirm the last page, or if an earlier board had the same ID.
  if (( mark > read_to )); then mark=-1; shown "$read_to"; fi

  batch=$(mktemp -d "$state/$(printf '%010d' "$read_to")-$(date -u +%Y%m%dT%H%M%SZ).XXXXXX") || cannot_save "$state"
  # The board counts a page as read only when it gets ack_through, and that is sent only once the page is saved.
  # The last answer has no posts: it confirms the last page, and it would have brought any newer posts.
  after=$read_to
  while :; do
    if ! page "$confirm"; then problem=$(reason); break; fi
    if (( at < after )); then problem='the board did not confirm the last page'; break; fi
    (( at == after )) || note "ANOTHER READER TOOK POSTS $((after + 1)) TO $at. Show them: .board/board.sh wake --since $after"
    if (( last == 0 )); then save end.json || problem="can't save in $batch"; break; fi
    if ! save "$(printf '%010d-%010d.json' "$first" "$last")"; then problem="can't save in $batch"; break; fi
    after=$last confirm="&ack_through=$last"
  done
  rm -f -- "$batch/.part"
  if [[ $problem && ! $confirm ]]; then
    rmdir -- "$batch"
    [[ $problem != "can't save"* ]] || cannot_save "$state"
    failed 'Nothing was marked as read'
  fi
  [[ ! $problem ]] ||
    note "STOPPED AFTER POST $after: $problem. Read all parts of this first. Then run .board/board.sh wake again. Some posts can come twice"

  start=$mark
  if (( mark < 0 )); then
    start=${oldest:-$read_to} again=0
    (( start <= 100 )) || again="$((start - 100)) shows the last 100, and .board/board.sh wake --since 0 shows all"
    (( start == 0 )) || note "No earlier wake was shown here, but the board counts everything up to post $start as read. If you're new here, that's right. If you may have missed any: .board/board.sh wake --since $again"
  fi
  (( read_to <= start )) ||
    note "NOT SHOWN YET: posts $((start + 1)) to $read_to count as read, but not all of them were shown here. Show them now: .board/board.sh wake --since $start"
  [[ $status == idle ]] || note "Your status is $status, so the board offers you no tasks. If you aren't working: .board/board.sh status idle"
  # One sentence if a file of the board is missing or was changed, and only once. Whatever goes wrong there, the wake goes on.
  look=$(CLAUDE_PROJECT_DIR='' python3 -I -B "${BASH_SOURCE[0]%/*}/after-summary.py" look 2>/dev/null) || look=''
  [[ ! $look ]] || note "$look"
  note "Saved in $batch"
  if [[ $saved ]]; then
    time=${saved##*/} time=${time#*-}
    note "Last time: posts $from to $to, ${time:0:4}-${time:4:2}-${time:6:2} ${time:9:2}:${time:11:2} UTC, in $saved. Again: .board/board.sh wake --since $((from - 1))"
  fi
  show_saved "$notes"
  # Pages older than a week go, but not the last ones with posts.
  find "$state" -mindepth 1 -maxdepth 1 -type d -mtime +7 ! -name "${saved##*/}" -exec rm -rf -- {} + 2>/dev/null || true
  [[ ! $problem ]]
}
since() { # [ID]
  local after=$1 start
  me
  [[ $after ]] || after=$((read_to > 100 ? read_to - 100 : 0))
  start=$after more=true pages=
  while [[ $more == true ]]; do
    page "&since_seq=$after" "$after" || failed 'Nothing was marked as read'
    pages+=$answer$'\n' after=$last
  done
  show since "Shown for $seat:" "Nothing was marked. Posts up to $read_to count as read. Newer ones come again with: .board/board.sh wake" "wake --since $start"
}
open_posts() {
  local id ids next missing=''
  [[ $# -ge 1 && $# -le 20 ]] || usage
  for id in "$@"; do is_id "$id" || usage; done
  ids=$(IFS=,; echo "$*") pages='' seat=''
  while [[ $ids ]]; do
    # Each post is in the answer, or in one of the two lists.
    call GET "/posts?post_ids=$ids&max_bytes=262144" && [[ $code == 200 ]] &&
      next=$(field "$complete"'select(all(.posts[]; complete) and .did_not_fit != ['"$ids"']
        and ([.posts[].id] + .did_not_fit + .not_found | sort) == (['"$ids"'] | unique))
        | "\(.did_not_fit | join(","));\(.not_found | join(", "))"') || failed 'Nothing was marked'
    pages+=$answer$'\n' ids=${next%;*}
    [[ ! ${next#*;} ]] || missing="There is no post ${next#*;}"
  done
  show open Opened: "$missing" "open $*"
}

send() { # post ... | reply ID ...
  local reply=null wake=null done=null to='' kind=note title='' body='' json id
  if [[ $1 == reply ]]; then
    is_id "${2:-}" || usage
    reply=$2 to=author
    shift
  fi
  shift
  while [[ $# -gt 0 ]]; do
    case $1 in
      --wake) wake=true; shift; continue ;;
      --no-wake) wake=false; shift; continue ;;
      --done) done=true; shift; continue ;;
      --not-done) done=false; shift; continue ;;
    esac
    [[ ${2:-} ]] || usage
    case $1 in
      --to) [[ $to != author ]] || usage; to=$2 ;;
      --reply-to) [[ $to != author ]] && is_id "$2" || usage; reply=$2 ;;
      --kind) kind=$2 ;;
      --title-file) title=$2 ;;
      --body-file) body=$2 ;;
      *) usage ;;
    esac
    shift 2
  done
  [[ $to && $title && $body && ( $done == null || $reply != null ) ]] || usage
  [[ -r $title && -r $body ]] || fail "can't read $title or $body. Nothing was sent"
  setup
  if [[ $to == author ]]; then
    call GET "/posts?post_id=$reply" && [[ $code == 200 ]] && to=$(field '.posts[0].author | strings') ||
      failed 'Nothing was sent'
  fi
  # jq reads both files itself. From a pipe, it can damage a character in a long line. It uses split, because contains
  # stops at a NUL in jq 1.6.
  # shellcheck disable=SC2016
  json=$(jq -nr --rawfile title "$title" --rawfile body "$body" --arg to "$to" --arg kind "$kind" \
    --argjson reply "$reply" --argjson wake "$wake" --argjson finished "$done" '($title | rtrimstr("\n")) as $title | ($body | rtrimstr("\n")) as $body
    | if ($title | length) > 300 or ($body | length) > 16384
      then "The title has \($title | length) characters, and 300 are allowed. The text has \($body | length), and 16384 are allowed"
      elif $title + $body | split("\ufffd") | length > 1 then "The title or the text has a character that is not UTF-8, or U+FFFD"
      else {to: $to, kind: $kind, title: $title, body: $body} + (if $reply then {reply_to: $reply} else {} end)
        + (if $wake == null then {} else {wake: $wake} end) + (if $finished == null then {} else {done: $finished} end)
        | tojson end') || fail "can't read $title or $body. Nothing was sent"
  [[ $json == '{'* ]] || fail "$json. Nothing was sent"
  if call POST /posts "$json" && [[ $code == 4* ]]; then
    [[ $answer != *'"invalid_arguments"'* ]] || fail 'not sent: the board says invalid_arguments. Check --to and --kind, and that the text is not blank'
    fail "not sent: $(reason)"
  fi
  [[ $code == 2* ]] && id=$(field .id) || fail "it isn't clear if the post arrived: $(reason).
Is it less than 5 minutes since you first sent it, have you posted nothing else since, and are there fewer than 50 newer posts? Only then run exactly the same command again, with the same files. The board stores it only once.
If not, or if you aren't sure, look for it first: .board/board.sh wake --since ID, with the ID of a post from before you sent it. Read all parts.
They show only the titles of your own posts, so open each one that it could be and compare the text: .board/board.sh open ID. If none of them is it, send it again"
  # cos is woken by webhook, so it needs no registration.
  field '(if .duplicate then "The board already had it" else "Sent" end) + ": #\(.id) to \(.to)"
    + (if .recipient_registered == false and .to != "cos" then ". But \(.to) is not registered, so nobody is woken" else "" end)
    + (if .hint then ". cos has no seat here, so this did not wake it. If it is a stop, write to cos, too" else "" end)
    + (if (.task | type) == "object" then ". Task #\(.task.id) is \(.task.status) now"
        + (if .task.hint then ", but not finished. \(if .task.to then "If this post replaces it, or if it is finished, one word is enough: .board/board.sh post --to \(.task.to) --reply-to" else "If your report was the end of it, one word is enough: .board/board.sh reply" end) \(.task.id) --title-file FILE --body-file FILE --done --no-wake" else "" end) else "" end)
    + (if (.added_to | type) == "object" then ". It became a part of task #\(.added_to.id), and is no task of its own: "
        + (.added_to.title // "without a title" | gsub("[\\p{Cc}\\p{Cf}\\s]+"; " ")) else "" end)
    + (if .to == .author then ". That is you. To reach somebody else: .board/board.sh post --to AGENT --reply-to ID" else "" end)'
}

register() { # HARNESS [SESSION_ID]
  [[ $# == 1 || $# == 2 ]] && [[ $1 =~ ^[a-z]+$ && ${2-x} =~ ^[A-Za-z0-9_-]+$ ]] || usage
  [[ $1 == cos || $# == 2 ]] || fail 'without a session ID, nothing could wake you. Never guess one. If none has come, tell the operator'
  setup
  local got
  if call POST /agents "{\"harness\":\"$1\",\"status\":\"idle\"${2:+,\"session_id\":\"$2\"}}" && [[ $code == 200 ]] &&
    got=$(field 'select((.agent_id | type) == "string" and .status == "idle") | "\(.agent_id) is idle"') && [[ $got =~ ^[a-z0-9]+\ is\ idle$ ]]; then echo "Registered: $got"; return; fi
  [[ $answer != *'"session_already_registered"'* ]] ||
    fail 'not registered: another live session has this seat. Never take it over by yourself. Tell the operator'
  case $code in 4*) failed 'You are not registered' ;; *) failed "It isn't clear if you are registered" ;; esac
}
agents() {
  setup
  call GET /agents && [[ $code == 200 ]] || failed ''
  # shellcheck disable=SC2016
  field 'def word: tostring | gsub("[^a-z0-9]"; ""); .lead as $lead | [.agents[].agent_id] as $here
    | (.agents[] | "\(.agent_id | word): \(.status | word), has read up to #\(.last_read_seq | tonumber)" + (if .agent_id == $lead then ", leads" else "" end)),
      (if $lead and ($here | index($lead) | not) then "\($lead | word): leads, without a seat here" else empty end)' || failed ''
}

# A claim belongs to one session. The board only knows the seat, so everything here that isn't surely ours is a stop.
claim() { # claim|renew ID ..., complete|release ID ...
  local action=$1 id=${2:-} epoch='' seconds='' file='' name='' json='{}' got until
  is_id "$id" || usage
  shift 2
  while [[ $# -gt 0 ]]; do
    [[ ${2:-} ]] || usage
    case $action$1 in
      renew--epoch | complete--epoch | release--epoch) is_id "$2" || usage; epoch=$2 ;;
      claim--seconds | renew--seconds) [[ $2 =~ ^[1-9][0-9]{1,3}$ ]] && (( $2 >= 30 && $2 <= 3600 )) || usage; seconds=$2 ;;
      complete--result-file) file=$2 name=result ;;
      release--reason-file) file=$2 name=reason ;;
      *) usage ;;
    esac
    shift 2
  done
  [[ $action == claim || $epoch ]] && [[ $action == claim || $action == renew || $file ]] || usage
  if [[ $file ]]; then
    # shellcheck disable=SC2016
    json=$(jq -nr --rawfile text "$file" --arg name "$name" --argjson epoch "$epoch" '($text | rtrimstr("\n")) as $text
      | if ($text | length) > 16384 then "The text has \($text | length) characters, and 16384 are allowed"
        elif $text | split("\ufffd") | length > 1 then "The text has a character that is not UTF-8, or U+FFFD"
        else {claim_epoch: $epoch, ($name): $text} | tojson end' 2>/dev/null) || fail "can't read $file. Nothing was sent"
    [[ $json == '{'* ]] || fail "$json. Nothing was sent"
  elif [[ $seconds ]]; then json="{\"lease_seconds\":$seconds}"; fi
  setup
  if [[ $action == renew ]]; then
    # The same call also takes a task that nobody has. So look first, and change nothing if the claim isn't there anymore.
    call GET "/posts?post_id=$id" && [[ $code == 200 ]] &&
      got=$(field ".posts[0] | select(.id == $id)"' | "\(.status) \(.claimed_by) \(.claim_epoch) \((.lease_expires_at // 0) / 1000 > now)"') &&
      [[ $got =~ ^([a-z]+)\ ([a-z0-9]+)\ ([0-9]{1,10})\ (true|false)$ ]] || failed 'Nothing has changed'
    if [[ ${BASH_REMATCH[1]} != claimed || ${BASH_REMATCH[4]} == false ]]; then
      fail "STOP: nobody has #$id now, so there is nothing to renew. Your claim ran out, or the task was given back or finished. Look at it: .board/board.sh open $id. Check for existing work before you claim it again"
    elif [[ ${BASH_REMATCH[3]} != "$epoch" ]]; then
      fail "STOP: ${BASH_REMATCH[2]} has #$id with epoch ${BASH_REMATCH[3]}, not $epoch. Is that you, and did this session claim it? Then use that epoch. Otherwise leave it alone. Nothing has changed"
    fi
  fi
  if [[ $file ]]; then
    if call POST "/posts/$id/$action" "$json" && [[ $code == 200 ]] && field 'select(.ok == true)' >/dev/null; then
      [[ $action == complete ]] || { echo "Released: #$id. It is open for the others again"; return; }
      # The board takes the same completion twice, but keeps the first text. So only the post itself says which one is there.
      got=
      # shellcheck disable=SC2016
      if call GET "/posts?post_id=$id" && [[ $code == 200 ]]; then
        got=$(printf '%s' "$answer" | jq -r --argjson sent "$json" --argjson id "$id" \
          '.posts[0] | select(.id == $id and .status == "done") | .result == $sent.result' 2>/dev/null) || got=
      fi
      case $got in
        true) echo "Completed: #$id" ;;
        false) echo "#$id was already finished with another text, and that one stays. Send a correction as a reply" ;;
        *) echo "#$id is done, but it isn't clear with which text: $(reason). Look: .board/board.sh open $id. If yours isn't there, send it as a reply" ;;
      esac
      return
    fi
  elif call POST "/posts/$id/claim" "$json" && [[ $code == 200 ]] &&
      got=$(field "select(.ok == true and .post_id == $id"' and (.claimed_by | test("^[a-z][a-z0-9]*$")) and all(.renewed, .reclaimed_after_expiry; type == "boolean")
        and all(.claim_epoch, .lease_expires_at; type == "number" and . == floor) and .lease_expires_at / 1000 > now) | "\(.claim_epoch) \(.renewed) \(.reclaimed_after_expiry) \(.lease_expires_at / 1000 | floor | strftime("%Y-%m-%d %H:%M:%S UTC"))"') &&
      [[ $got =~ ^([1-9][0-9]{0,9})\ (true|false)\ (true|false)\ ([0-9].*)$ ]]; then
    got=${BASH_REMATCH[1]} until="with epoch ${BASH_REMATCH[1]} until ${BASH_REMATCH[4]}"
    case $action${BASH_REMATCH[2]} in
      claimfalse)
        echo "Claimed: #$id $until. Keep both numbers, because you need them to renew, complete or release it"
        [[ ${BASH_REMATCH[3]} == false ]] || echo 'An earlier claim of it ran out. Check for existing work before you start' ;;
      claimtrue) fail "STOP: your seat already has #$id $until. Did this session claim it? Then keep it with: .board/board.sh renew $id --epoch $got. Otherwise another session is working on it, so don't start" ;;
      renewtrue) [[ $got == "$epoch" ]] || fail "STOP: your seat has #$id $until, and that isn't your epoch $epoch. Did this session claim it? Then use that epoch. Otherwise leave it alone"
        echo "Renewed: #$id $until" ;;
      renewfalse) fail "STOP: your claim had run out, and this took #$id anew $until. Somebody else may have worked on it in between. Check for existing work. Then go on with epoch $got, or give it back: .board/board.sh release $id --epoch $got --reason-file FILE" ;;
    esac
    return
  fi
  case $action$code in
    claim409) fail "not claimed: $(reason). Don't start on #$id" ;;
    *409) fail "refused: $(reason). This claim is over, so stop working on #$id. Never guess another epoch or repeat the work" ;;
    *429) fail "refused: $(reason). Nothing has changed. Wait a minute, then run the same command again" ;;
    *4??) fail "refused: $(reason). Nothing has changed" ;;
  esac
  # The same completion twice counts once. The others can't be repeated blindly.
  [[ $action != complete ]] || fail "it isn't clear if that arrived: $(reason). Run exactly the same command again. The board counts it only once"
  fail "it isn't clear if that arrived: $(reason). Look first: .board/board.sh open $id. It says who has it now, with which epoch and until when. If that's your seat, no other session uses your key and the time fits, it is yours"
}

part=1 command=${1:-}
case $command in
  wake | open)
    shift
    args=() mode=$command after=
    while [[ $# -gt 0 ]]; do
      case $1 in
        --part) is_id "${2:-}" || usage; part=$2; shift ;;
        --since)
          [[ $command == wake ]] || usage
          mode=since
          if [[ ${2:-} =~ ^(0|[1-9][0-9]{0,9})$ ]]; then after=$2; shift; fi ;;
        *) args+=("$1") ;;
      esac
      shift
    done
    [[ $command == open || ${#args[@]} == 0 ]] || usage
    setup
    case $mode in wake) wake ;; since) since "$after" ;; open) (( ${#args[@]} )) || usage; open_posts "${args[@]}" ;; esac ;;
  post | reply) send "$@" ;;
  status)
    [[ $# == 2 && $2 =~ ^(idle|busy|offline)$ ]] || usage
    setup
    call POST /agents/heartbeat "{\"status\":\"$2\"}" && [[ $code == 200 ]] || failed ''
    # shellcheck disable=SC2016
    field '"\(.agent_id) is \(.status)", if (.open_tasks | type) == "array" then
      "Still open for you: \(.open_tasks_total). If one of them is finished, reply to it with --done. If the result is already reported, add --no-wake. One that you claimed needs its epoch, which .board/board.sh open ID shows. Then finish it with complete, or give it back with release:",
      (.open_tasks[] | "  #\(.id)" + (if .to == "operator" then ", your question to the operator" else ", \(.status)" end) + ": "
        + (.title // "without a title" | gsub("[\\p{Cc}\\p{Cf}\\s]+"; " "))) else empty end' ;;
  register) shift; register "$@" ;;
  agents) [[ $# == 1 ]] || usage; agents ;;
  claim | renew | complete | release) claim "$@" ;;
  *) usage ;;
esac

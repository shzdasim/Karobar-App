#!/usr/bin/env bash
# City Pharmacy Android -- expanded CI emulator flow (Malik, 2026-12-21).
#
# Drives the REAL published APK on a GitHub Actions KVM emulator through
# the guest journey: onboarding -> home -> pull-to-refresh -> deals ->
# prescription -> profile/login -> search -> product detail -> quantity
# popup -> cart -> checkout login-gate -> orders login-gate (drawer) ->
# update-check dialog. Every step captures a screenshot AND the UIAutomator
# hierarchy XML, and asserts expected on-screen text from that hierarchy
# (the app has no Compose testTags, so visible text / content-descriptions
# are the contract). A screen recording and full logcat are captured too.
#
# Honest limits, by design:
#  - Checkout form and My Orders need a verified account (WhatsApp OTP);
#    CI has no account, so those steps assert the login gate instead of
#    faking a login. No order is ever placed from CI.
#  - The update dialog is exercised through the real "CHECK FOR UPDATES"
#    button (checking / up-to-date / problem states). There is no mock
#    update server and no production backdoor; "Update now" is never tapped.
#  - Product-dependent steps need the live catalogue to load in the
#    emulator; if it does not, they are recorded as FAIL (not silently
#    skipped) so a broken catalogue is visible in the report.
#
# Usage (CI):  EMU_WIDTH=1080 EMU_HEIGHT=2400 EMU_DENSITY=420 \
#              APK_PATH=apk/CityPharmacy-Android.apk \
#              bash city-pharmacy-android/ci/emulator-flow.sh
# Self-test:   EMULATOR_FLOW_SELF_TEST=1 bash .../emulator-flow.sh
#              (parser unit checks only; no adb/device needed)
#
# Exit code: 0 = every assertion passed, 1 = at least one FAIL.
# There are no silent skips: a journey step that cannot be reached or
# tapped is a FAIL, so a broken screen can never hide as a green run.
# The workflow job is continue-on-error, so a red flow never blocks a
# release, but the workflow copies assertions.txt into the run summary
# and raises an error annotation on any FAIL -- visible without
# downloading artifacts.
#
# Label casing is the hierarchy's, not the source string's: PrimaryButton
# / SecondaryButton uppercase their label (CityComponents.kt), so the
# guest profile button reads "LOGIN / REGISTER" on screen even though
# App.kt passes "Login / Register". Exact-match needles must use the
# rendered case.

set -u

PKG="com.citypharmacy.customer"
ACTIVITY="$PKG/.MainActivity"
WIDTH="${EMU_WIDTH:-1080}"
HEIGHT="${EMU_HEIGHT:-2400}"
DENSITY="${EMU_DENSITY:-420}"
APK_PATH="${APK_PATH:-apk/CityPharmacy-Android.apk}"
OUT="${EMU_OUT:-emulator-artifacts}"
SHOTS="$OUT/screenshots"
HIER="$OUT/hierarchy"
REPORT="$OUT/assertions.txt"
FAILURES=0
PASSES=0
STEP_NO=0
VIDEO_STARTED=0

# ---------------------------------------------------------------- parser
# Prints "x y" centre of the first node whose text or content-desc matches.
# Args: xml-file mode(exact|contains) needle
find_node() {
  python3 - "$1" "$2" "$3" <<'PYEOF'
import re, sys
import xml.etree.ElementTree as ET

path, mode, needle = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    root = ET.parse(path).getroot()
except Exception:
    sys.exit(1)
for node in root.iter("node"):
    for attr in ("text", "content-desc"):
        value = node.get(attr) or ""
        hit = value == needle if mode == "exact" else needle in value
        if hit:
            m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", node.get("bounds") or "")
            if m:
                x1, y1, x2, y2 = map(int, m.groups())
                print((x1 + x2) // 2, (y1 + y2) // 2)
                sys.exit(0)
sys.exit(1)
PYEOF
}

# True if any node text/content-desc matches.
has_node() { find_node "$1" "$2" "$3" >/dev/null 2>&1; }

if [ "${EMULATOR_FLOW_SELF_TEST:-0}" = "1" ]; then
  TMP="$(mktemp -d)"
  cat > "$TMP/sample.xml" <<'XMLEOF'
<hierarchy><node text="" content-desc="" bounds="[0,0][1080,2400]">
<node text="SKIP" content-desc="" bounds="[850,180][1010,260]"/>
<node text="Search for &quot;Panadol&quot;" content-desc="" bounds="[60,300][1020,420]"/>
<node text="" content-desc="Increase quantity" bounds="[700,1500][800,1600]"/>
<node text="Add to cart · Rs 120" content-desc="" bounds="[60,2100][1020,2220]"/>
<node text="LOGIN / REGISTER" content-desc="" bounds="[60,1700][1020,1830]"/>
</node></hierarchy>
XMLEOF
  fail=0
  [ "$(find_node "$TMP/sample.xml" exact SKIP)" = "930 220" ] || { echo "FAIL exact SKIP"; fail=1; }
  [ "$(find_node "$TMP/sample.xml" contains 'Search for')" = "540 360" ] || { echo "FAIL contains Search"; fail=1; }
  [ "$(find_node "$TMP/sample.xml" exact 'Increase quantity')" = "750 1550" ] || { echo "FAIL content-desc"; fail=1; }
  has_node "$TMP/sample.xml" contains "Add to cart" || { echo "FAIL has Add to cart"; fail=1; }
  # Rendered-case regression: PrimaryButton uppercases, so the guest
  # profile button is "LOGIN / REGISTER" in the hierarchy. The old
  # mixed-case needle must NOT match it (that was a live flow bug).
  [ "$(find_node "$TMP/sample.xml" exact 'LOGIN / REGISTER')" = "540 1765" ] || { echo "FAIL exact LOGIN / REGISTER"; fail=1; }
  if has_node "$TMP/sample.xml" exact "Login / Register"; then echo "FAIL mixed-case Login / Register matched uppercase node"; fail=1; fi
  if has_node "$TMP/sample.xml" exact "Nope"; then echo "FAIL absent node matched"; fail=1; fi
  if has_node "$TMP/missing.xml" exact "SKIP"; then echo "FAIL missing file matched"; fail=1; fi
  rm -rf "$TMP"
  [ "$fail" = "0" ] && echo "emulator-flow parser self-test: PASS (8/8)"
  exit "$fail"
fi

# ---------------------------------------------------------------- helpers
mkdir -p "$SHOTS" "$HIER"
: > "$REPORT"

log() { echo "$*" | tee -a "$REPORT"; }
pass() { PASSES=$((PASSES + 1)); log "PASS  $*"; }
fail() { FAILURES=$((FAILURES + 1)); log "FAIL  $*"; }
# No skip(): an unreachable journey step is a FAIL (see header). Steps
# already covered by an earlier FAIL use log() to say so, not a skip.

dump_hierarchy() { # $1 = output xml path
  # Delete the stale dump on BOTH sides first. uiautomator dump can fail
  # (mid-animation, window transition); without this, cat would happily
  # return the PREVIOUS screen's XML and assertions/taps would judge --
  # and tap -- a screen that is no longer showing.
  adb shell rm -f /sdcard/window_dump.xml >/dev/null 2>&1
  rm -f "$1"
  adb shell uiautomator dump /sdcard/window_dump.xml >/dev/null 2>&1
  adb exec-out cat /sdcard/window_dump.xml > "$1" 2>/dev/null
  [ -s "$1" ] && grep -q '<hierarchy' "$1"
}

capture() { # $1 = slug; screenshot + hierarchy, echoes hierarchy path
  STEP_NO=$((STEP_NO + 1))
  local base
  base="$(printf '%02d-%s' "$STEP_NO" "$1")"
  rm -f "$SHOTS/$base.png" "$HIER/$base.xml"
  adb exec-out screencap -p > "$SHOTS/$base.png" 2>/dev/null
  dump_hierarchy "$HIER/$base.xml" || true
  echo "$HIER/$base.xml"
}

# Wait (up to $3 seconds, default 20) for text; leaves last dump in $LAST_XML.
LAST_XML="$HIER/.last.xml"
wait_for() { # mode needle [seconds]
  local mode="$1" needle="$2" limit="${3:-20}" waited=0
  while [ "$waited" -lt "$limit" ]; do
    if dump_hierarchy "$LAST_XML" && has_node "$LAST_XML" "$mode" "$needle"; then
      return 0
    fi
    sleep 2
    waited=$((waited + 2))
  done
  dump_hierarchy "$LAST_XML" || true
  return 1
}

assert_text() { # label mode needle [seconds]
  if wait_for "$2" "$3" "${4:-20}"; then
    pass "$1 (found: $3)"
    return 0
  fi
  fail "$1 (missing: $3)"
  return 1
}

assert_any() { # label seconds needle...  (contains match, any one wins)
  local label="$1" limit="$2"; shift 2
  local waited=0 needle
  while [ "$waited" -lt "$limit" ]; do
    if dump_hierarchy "$LAST_XML"; then
      for needle in "$@"; do
        if has_node "$LAST_XML" contains "$needle"; then
          pass "$label (found: $needle)"
          return 0
        fi
      done
    fi
    sleep 2
    waited=$((waited + 2))
  done
  fail "$label (none of: $*)"
  return 1
}

tap_text() { # mode needle [seconds] -- tap centre of matching node
  local mode="$1" needle="$2"
  if wait_for "$mode" "$needle" "${3:-20}"; then
    local xy
    xy="$(find_node "$LAST_XML" "$mode" "$needle")" || return 1
    # shellcheck disable=SC2086
    adb shell input tap $xy
    sleep 1
    return 0
  fi
  return 1
}

tap_xy() { adb shell input tap "$1" "$2"; sleep 1; }
swipe() { adb shell input swipe "$1" "$2" "$3" "$4" "${5:-500}"; sleep 1; }
back() { adb shell input keyevent 4; sleep 1; }

pct_x() { echo $((WIDTH * $1 / 100)); }
pct_y() { echo $((HEIGHT * $1 / 100)); }

stop_video() {
  if [ "$VIDEO_STARTED" = "1" ]; then
    adb shell killall -INT screenrecord >/dev/null 2>&1 || true
    sleep 3
    adb pull /sdcard/emulator-flow.mp4 "$OUT/emulator-flow.mp4" >/dev/null 2>&1 || true
    VIDEO_STARTED=0
  fi
}

finish() {
  stop_video
  adb logcat -d > "$OUT/logcat.txt" 2>/dev/null || true
  grep -E "FATAL EXCEPTION|AndroidRuntime" "$OUT/logcat.txt" > "$OUT/logcat-crashes.txt" 2>/dev/null || true
  if grep -q "FATAL EXCEPTION" "$OUT/logcat-crashes.txt" 2>/dev/null; then
    fail "no fatal crash in logcat"
  else
    pass "no fatal crash in logcat"
  fi
  adb shell dumpsys package "$PKG" > "$OUT/package.txt" 2>/dev/null || true
  {
    echo "---- summary: $PASSES pass, $FAILURES fail ----"
    echo "size=${WIDTH}x${HEIGHT} density=$DENSITY apk=$APK_PATH"
  } | tee -a "$REPORT"
  md5sum "$SHOTS"/*.png >> "$REPORT" 2>/dev/null || true
  ls -la "$OUT" "$SHOTS"
  [ "$FAILURES" = "0" ]
}

# ---------------------------------------------------------------- setup
log "City Pharmacy emulator flow ${WIDTH}x${HEIGHT}@${DENSITY} apk=$APK_PATH"
adb shell wm size "${WIDTH}x${HEIGHT}" >/dev/null
adb shell wm density "$DENSITY" >/dev/null
adb shell settings put global hide_error_dialogs 1 >/dev/null
adb shell settings put global window_animation_scale 0 >/dev/null
adb shell settings put global transition_animation_scale 0 >/dev/null
adb shell settings put global animator_duration_scale 0 >/dev/null

if adb install -r "$APK_PATH" > "$OUT/install.txt" 2>&1; then
  pass "APK installs"
else
  fail "APK installs (see install.txt)"
  finish
  exit 1
fi
adb shell pm clear "$PKG" >/dev/null 2>&1 || true
adb logcat -c >/dev/null 2>&1 || true

# Screen recording for the whole journey (Android caps at 180s; the flow
# is paced to fit -- waits only burn time while content is missing).
adb shell screenrecord --time-limit 180 /sdcard/emulator-flow.mp4 >/dev/null 2>&1 &
VIDEO_STARTED=1

adb shell am start -n "$ACTIVITY" >/dev/null
sleep 6

# ---------------------------------------------------------------- onboarding
capture onboarding >/dev/null
if assert_text "onboarding shows SKIP" exact "SKIP" 30; then
  tap_text exact "SKIP" 10 || tap_xy "$(pct_x 87)" "$(pct_y 10)"
else
  # pm clear ran before launch, so onboarding must show; assert_text
  # above already recorded the FAIL. Continue so the rest of the
  # journey still produces evidence.
  log "NOTE  onboarding SKIP tap not attempted (already FAIL above)"
fi

# ---------------------------------------------------------------- home
assert_any "home shell visible" 30 "HOME" "Categories" "Loading categories"
assert_text "home bottom nav DEALS" exact "DEALS" 10
capture home >/dev/null
# Catalogue may still be loading; give it time before product steps.
wait_for exact "Categories" 45 || true
capture home-loaded >/dev/null

# ---------------------------------------------------------------- pull refresh
# Pull down from upper content area; the refresh indicator may already be
# gone by capture time, so the assertion is: still on home, no crash.
swipe "$(pct_x 50)" "$(pct_y 30)" "$(pct_x 50)" "$(pct_y 68)" 650
capture pull-refresh >/dev/null
sleep 4
assert_any "home survives pull-to-refresh" 20 "HOME" "Categories"
capture pull-refresh-done >/dev/null

# ---------------------------------------------------------------- deals
tap_text exact "DEALS" 10 || tap_xy "$(pct_x 30)" "$(pct_y 93)"
assert_any "deals screen" 20 "Today's deals" "No deals right now"
capture deals >/dev/null

# ---------------------------------------------------------------- prescription
tap_text exact "PRESCRIPTION" 10 || tap_xy "$(pct_x 70)" "$(pct_y 93)"
assert_text "prescription screen" exact "Order with a prescription" 20
capture prescription >/dev/null

# ---------------------------------------------------------------- profile + login
tap_text exact "USER" 10 || tap_xy "$(pct_x 90)" "$(pct_y 93)"
assert_text "profile (guest) screen" exact "My account" 20
capture profile-guest >/dev/null
# PrimaryButton uppercases its label: hierarchy text is LOGIN / REGISTER.
if tap_text exact "LOGIN / REGISTER" 10; then
  assert_any "register/login screen" 20 "Create your account" "Welcome back"
  capture login-register >/dev/null
  if tap_text exact "LOG IN" 10; then
    assert_text "login form" exact "Welcome back" 15
    capture login-form >/dev/null
  else
    fail "login form tap (LOG IN not found on register screen)"
  fi
  tap_text exact "Back to browsing" 10 || back
else
  fail "login screen (LOGIN / REGISTER not found on guest profile)"
fi

# ---------------------------------------------------------------- search
tap_text exact "HOME" 10 || tap_xy "$(pct_x 10)" "$(pct_y 93)"
wait_for exact "Categories" 30 || true
if tap_text contains "Search for" 15; then
  assert_any "search/products screen" 20 "What do you need today?" "Search medicine, generic, brand"
  capture search >/dev/null
  if tap_text contains "Search medicine, generic, brand" 10; then
    adb shell input text pan
    sleep 3
    capture search-typed >/dev/null
    # Suggestions or results or an honest no-match are all valid states;
    # the field must still be there and the app alive.
    assert_any "search typing state" 15 "pan" "No match found" "medicine"
    back # close keyboard
    tap_text exact "Clear search" 5 || true
  else
    fail "search typing (search field not found)"
  fi
else
  fail "search entry (Search for… teaser not found on home)"
fi

# ---------------------------------------------------------------- product + quantity + cart
# Needs the live catalogue. Wait for an enabled Add button.
if wait_for exact "Add" 60; then
  pass "catalogue products loaded (Add visible)"
  capture products >/dev/null

  # Product detail: tap the first Available badge (inside the card).
  if tap_text exact "Available" 10; then
    assert_any "product detail" 20 "Quantity" "Choose quantity type" "Related medicines"
    capture product-detail >/dev/null
    tap_text exact "Back" 5 || back
  else
    fail "product detail (no Available badge to tap)"
  fi

  # Quantity popup via Add, bump quantity, confirm into cart.
  if tap_text exact "Add" 15; then
    assert_any "quantity popup" 15 "Choose quantity type" "Quantity"
    capture quantity-popup >/dev/null
    tap_text exact "Increase quantity" 5 || true
    sleep 1
    capture quantity-popup-plus >/dev/null
    if tap_text contains "Add to cart" 10; then
      pass "quantity popup confirms into cart"
    else
      fail "quantity popup confirms into cart (Add to cart not found)"
      back
    fi
  else
    fail "quantity popup (Add not tappable)"
  fi

  # Cart via raised centre button.
  tap_text exact "CART" 10 || tap_xy "$(pct_x 50)" "$(pct_y 93)"
  assert_any "cart screen" 20 "Review your medicines" "Your cart is empty"
  capture cart >/dev/null

  # Checkout is login-gated for guests: assert the gate, never place order.
  if tap_text exact "LOGIN & CHECKOUT" 10; then
    assert_any "checkout login gate" 20 "Login to place your order" "Create your account" "Welcome back"
    capture checkout-login-gate >/dev/null
    tap_text exact "Back to browsing" 10 || back
  else
    fail "checkout login gate (LOGIN & CHECKOUT not found; cart empty or button missing)"
  fi
else
  fail "catalogue products loaded (no Add button within 60s -- catalogue/Firebase?)"
  capture products-missing >/dev/null
  log "NOTE  product detail / quantity popup / cart / checkout gate not attempted (catalogue FAIL above)"
fi

# ---------------------------------------------------------------- orders gate via drawer
tap_text exact "HOME" 10 || tap_xy "$(pct_x 10)" "$(pct_y 93)"
sleep 2
if tap_text exact "Menu" 10; then
  assert_text "drawer shows My Orders" exact "My Orders" 15
  capture drawer >/dev/null
  if tap_text exact "My Orders" 10; then
    assert_any "orders login gate" 20 "Create your account" "Welcome back" "My orders" "No orders yet"
    capture orders-login-gate >/dev/null
    tap_text exact "Back to browsing" 10 || back
  else
    fail "orders login gate (My Orders not tappable in drawer)"
    back
  fi
else
  fail "drawer/orders gate (Menu not found on home)"
fi

# ---------------------------------------------------------------- update dialog (real check)
tap_text exact "USER" 10 || tap_xy "$(pct_x 90)" "$(pct_y 93)"
assert_text "profile again for update check" exact "My account" 20
# The button sits low on the guest profile; scroll until it appears.
found_update=0
for _ in 1 2 3; do
  if wait_for exact "CHECK FOR UPDATES" 5; then found_update=1; break; fi
  swipe "$(pct_x 50)" "$(pct_y 75)" "$(pct_x 50)" "$(pct_y 35)" 450
done
if [ "$found_update" = "1" ] && tap_text exact "CHECK FOR UPDATES" 10; then
  assert_any "update-check dialog" 45 \
    "Checking for updates" "Update available" "You're up to date" "Update problem"
  capture update-dialog >/dev/null
  # Dismiss safely -- NEVER tap Update now in CI.
  tap_text exact "Later" 3 || tap_text exact "OK" 3 || tap_text exact "Close" 3 || back
else
  fail "update-check dialog (CHECK FOR UPDATES not found on guest profile)"
fi

# ---------------------------------------------------------------- final home
tap_text exact "HOME" 10 || tap_xy "$(pct_x 10)" "$(pct_y 93)"
assert_any "final home" 20 "HOME" "Categories"
capture home-final >/dev/null

# finish() returns nonzero when any assertion FAILed; make that the
# script's exit code explicitly so the emulator step goes red (the job
# is continue-on-error, so the release is never blocked by it).
finish
exit $?

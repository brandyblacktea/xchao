#!/bin/bash
# 测试用假 pi：FAKE_MODE=hang 一律挂起；FAKE_MODE=report_fail 旬报那步失败、解析照转真 pi
args="$*"
if [ "$FAKE_MODE" = "hang" ]; then sleep 100; exit 0; fi
if [ "$FAKE_MODE" = "report_fail" ] && [[ "$args" == *"旬报"* ]]; then echo "boom" >&2; exit 1; fi
exec /home/box/.local/bin/pi "$@"

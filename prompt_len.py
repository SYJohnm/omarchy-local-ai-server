#!/usr/bin/env python3
"""Token count of the prompt a llama-server slot is reading.

ik_llama.cpp logs where each prompt batch starts but never the prompt's
length, so the widget had a rate and no percentage. /slots carries the prompt
text and /tokenize counts it. Prints "<id_task> <tokens>", or nothing.
"""

import sys

from slot_kv import call, check_url


def main():
    base = check_url(sys.argv[1].rstrip("/"))
    # /slots is answered between two batches, which can be several seconds.
    status, slots = call(base + "/slots", timeout=15)
    if status != 200 or not isinstance(slots, list):
        return
    for slot in slots:
        text = slot.get("prompt") if isinstance(slot, dict) else None
        if not isinstance(text, str) or not text:
            continue
        status, out = call(base + "/tokenize", "POST",
                           {"content": text, "parse_special": True}, timeout=15)
        tokens = out.get("tokens") if isinstance(out, dict) else None
        if status == 200 and isinstance(tokens, list):
            print(slot.get("id_task"), len(tokens))
            return


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, IndexError):
        pass

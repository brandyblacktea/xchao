"""皇上的旨意 -> 缓存键规范化（纯标准库）。"""

import re
import unicodedata

_CN_DIGITS = {
    "零": 0,
    "〇": 0,
    "一": 1,
    "二": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
    "两": 2,
}
_CN_UNITS = {"十": 10, "百": 100, "千": 1000}

# 汉字数字串 + 量词/单位
_NUMERAL_RE = re.compile(r"([零〇一二三四五六七八九十百千万两]+)([万两石旬人名件成年月])")

_LEADING = sorted(
    ["朕意", "朕欲", "朕命", "着", "命", "传旨", "谕"],
    key=len,
    reverse=True,
)
_TRAILING = sorted(["钦此", "速办", "务必", "即刻"], key=len, reverse=True)

_SYNONYMS = [
    ("开放海禁", "开海"),
    ("开海禁", "开海"),
    ("弛海禁", "开海"),
    ("选秀女", "选秀"),
    ("选淑女", "选秀"),
    ("许通商", "通商"),
    ("重修", "修"),
    ("营建", "修"),
    ("修建", "修"),
    ("迁都于", "迁都"),
    ("移都", "迁都"),
    ("徙都", "迁都"),
    ("宫殿", "宫"),
    ("大殿", "殿"),
]


def _parse_under_10000(text: str) -> int:
    total = 0
    num = 0
    for ch in text:
        if ch in _CN_DIGITS:
            num = _CN_DIGITS[ch]
        elif ch in _CN_UNITS:
            unit = _CN_UNITS[ch]
            if num == 0:
                num = 1
            total += num * unit
            num = 0
    return total + num


def _cn_numeral_to_arabic(text: str) -> str:
    """汉字数字 -> 阿拉伯数字；保留「万」这一级写法（三十万 -> 30万）。"""
    if "万" in text:
        head, _, tail = text.partition("万")
        value = _parse_under_10000(head) if head else 1
        result = f"{value}万"
        if tail:
            tail_value = _parse_under_10000(tail)
            if tail_value:
                result += str(tail_value)
        return result
    return str(_parse_under_10000(text))


def _replace_numeral(match: re.Match) -> str:
    return _cn_numeral_to_arabic(match.group(1)) + match.group(2)


def _strip_leading(text: str) -> str:
    changed = True
    while changed:
        changed = False
        for phrase in _LEADING:
            if text.startswith(phrase):
                text = text[len(phrase):]
                changed = True
                break
    return text


def _strip_trailing(text: str) -> str:
    changed = True
    while changed:
        changed = False
        for phrase in _TRAILING:
            if text.endswith(phrase):
                text = text[: -len(phrase)]
                changed = True
                break
    return text


def normalize_edict(s: str) -> str:
    # 1. 全角字母数字转半角（NFKC 同时会把全角标点变成 ASCII 标点）
    text = unicodedata.normalize("NFKC", s)

    # 2. 去掉所有空白与中英文标点
    text = "".join(
        ch
        for ch in text
        if not ch.isspace() and not unicodedata.category(ch).startswith("P")
    )

    # 3. 汉字数字串 + 量词 -> 阿拉伯数字
    text = _NUMERAL_RE.sub(_replace_numeral, text)

    # 4. 去掉句首套语与句末语气
    text = _strip_leading(text)
    text = _strip_trailing(text)

    # 5. 同义词替换
    for old, new in _SYNONYMS:
        text = text.replace(old, new)

    # 6. 转小写
    return text.lower()


if __name__ == "__main__":
    assert normalize_edict("朕欲开海禁，许浙闽通商。") == normalize_edict(
        "开放海禁 许浙闽通商"
    )
    assert "修三殿" in normalize_edict("重修三大殿")
    assert "30万两" in normalize_edict("拨银三十万两")
    assert normalize_edict("一条鞭") == "一条鞭"
    assert normalize_edict("三十万两") == "30万两"
    assert normalize_edict("两万") == "2万"
    assert normalize_edict("着重修大殿，钦此。") == "修殿"
    assert normalize_edict("开放海禁，速办") == normalize_edict("开海禁")
    print("OK")

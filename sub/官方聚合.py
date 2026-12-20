# 官方聚合 FongMi 爬虫 v1.0.1 分享版（Roman，2026-12-20；备线接入）
import json
import re
import time
from html import unescape
from urllib.parse import quote
from urllib.parse import unquote

from lxml import etree

try:
    from base.spider import Spider as BaseSpider
except Exception:
    class BaseSpider(object):
        pass


DEFAULT_RELAY = ""
UA = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/126.0.0.0 Safari/537.36"
)
TIMEOUT_MS = 8000
PAGE_SIZE = 30
CATEGORIES = [
    ["iqiyi_tv", "爱奇艺·电视剧"],
    ["iqiyi_movie", "爱奇艺·电影"],
    ["iqiyi_variety", "爱奇艺·综艺"],
    ["iqiyi_anime", "爱奇艺·动漫"],
    ["iqiyi_docu", "爱奇艺·纪录片"],
    ["iqiyi_short", "爱奇艺·短剧"],
    ["qq_tv", "腾讯·电视剧"],
    ["qq_movie", "腾讯·电影"],
    ["qq_variety", "腾讯·综艺"],
    ["qq_anime", "腾讯·动漫"],
    ["qq_docu", "腾讯·纪录片"],
    ["youku_tv", "优酷·电视剧"],
    ["youku_movie", "优酷·电影"],
    ["youku_variety", "优酷·综艺"],
    ["youku_anime", "优酷·动漫"],
    ["youku_docu", "优酷·纪录片"],
    ["mgtv_variety", "芒果·综艺"],
    ["mgtv_tv", "芒果·电视剧"],
    ["mgtv_movie", "芒果·电影"],
    ["bili_anime", "B站·番剧"],
    ["bili_guochuang", "B站·国创"],
    ["bili_tv", "B站·电视剧"],
    ["bili_movie", "B站·电影"],
    ["bili_docu", "B站·纪录片"],
    ["bili_variety", "B站·综艺"]
]
IQIYI_CHANNELS = {
    "iqiyi_tv": "2",
    "iqiyi_movie": "1",
    "iqiyi_variety": "6",
    "iqiyi_anime": "4",
    "iqiyi_docu": "3",
    "iqiyi_short": "35"
}
MGTV_CHANNELS = {
    "mgtv_variety": "1",
    "mgtv_tv": "2",
    "mgtv_movie": "3"
}
BILI_TYPES = {
    "bili_anime": "1",
    "bili_guochuang": "4",
    "bili_tv": "5",
    "bili_movie": "2",
    "bili_docu": "3",
    "bili_variety": "7"
}
QQ_CHANNELS = {
    "qq_tv": "100113",
    "qq_movie": "100173",
    "qq_variety": "100109",
    "qq_anime": "100119",
    "qq_docu": "100105"
}
YOUKU_SLUGS = {
    "youku_tv": "webtv",
    "youku_movie": "webmovie",
    "youku_variety": "webvariety",
    "youku_anime": "webcomic",
    "youku_docu": "webdocumentary"
}
QQ_OPTIONS = {
    "qq_tv": [
        ["sort", "排序", [
            ["最热", "75"],
            ["最新上架", "79"],
            ["高分好评", "85"],
        ]],
        ["itype", "类型", [
            ["类型", "-1"],
            ["爱情", "1"],
            ["都市", "2"],
            ["青春", "3"],
            ["奇幻", "4"],
            ["武侠", "5"],
            ["古装", "6"],
            ["科幻", "7"],
            ["猎奇", "8"],
            ["竞技", "9"],
            ["传奇", "10"],
            ["逆袭", "19"],
            ["军旅", "11"],
            ["家庭", "12"],
            ["喜剧", "13"],
            ["悬疑", "14"],
            ["权谋", "15"],
            ["革命", "16"],
            ["现实", "17"],
            ["刑侦", "18"],
            ["民国", "20"],
            ["IP改编", "21"],
        ]],
        ["ipay", "资费", [
            ["资费", "-1"],
            ["免费", "1"],
            ["限免", "2"],
            ["会员", "3"],
        ]],
        ["iarea", "地区", [
            ["地区", "-1"],
            ["内地", "0"],
            ["中国香港", "14"],
            ["中国台湾", "4"],
            ["美国", "8"],
            ["泰国", "9"],
            ["英国", "1"],
            ["韩国", "5"],
            ["日本", "10"],
            ["其他", "9999"],
        ]],
        ["iyear", "年份", [
            ["年份", "-1"],
            ["即将上线", "1"],
            ["2026", "2026"],
            ["2025", "2025"],
            ["2024", "2"],
            ["2023", "3"],
            ["2022", "4"],
            ["2021", "5"],
            ["2020-2016", "6"],
            ["2015-2011", "7"],
            ["2010-2000", "8"],
            ["更早", "9"],
        ]],
        ["theater", "剧场", [
            ["剧场", "-1"],
            ["X剧场", "1"],
            ["板凳单元", "2"],
            ["萤火单元", "3"],
            ["十分剧场", "4"],
        ]],
        ["award", "获奖", [
            ["奖项", "-1"],
            ["白玉兰奖", "1"],
            ["飞天奖", "2"],
            ["金鹰奖", "3"],
        ]],
    ],
    "qq_movie": [
        ["sort", "排序", [
            ["最热", "75"],
            ["最新", "83"],
            ["高分好评", "81"],
        ]],
        ["itype", "类型", [
            ["类型", "-1"],
            ["动作", "4"],
            ["喜剧", "3"],
            ["爱情", "5"],
            ["科幻", "12"],
            ["犯罪", "6"],
            ["冒险", "7"],
            ["恐怖", "11"],
            ["动画", "15"],
            ["战争", "8"],
            ["悬疑", "10"],
            ["灾难", "25"],
            ["青春", "26"],
        ]],
        ["ipay", "免费/VIP", [
            ["资费", "-1"],
            ["免费", "1"],
            ["会员", "8"],
            ["付费", "4"],
            ["限免", "3300"],
        ]],
        ["iarea", "地区", [
            ["地区", "-1"],
            ["内地", "100024"],
            ["中国香港", "100025"],
            ["中国台湾", "100026"],
            ["美国", "100029"],
            ["日本", "100027"],
            ["韩国", "100028"],
            ["泰国", "100031"],
            ["印度", "100030"],
            ["英国", "15"],
            ["法国", "16"],
            ["德国", "17"],
            ["加拿大", "18"],
            ["西班牙", "19"],
            ["意大利", "20"],
            ["澳大利亚", "21"],
            ["其他", "100033"],
        ]],
        ["iyear", "年份", [
            ["年份", "-1"],
            ["即将上线", "999"],
            ["2026", "2026"],
            ["2025", "2025"],
            ["2024", "2024"],
            ["2023", "2023"],
            ["2022", "2022"],
            ["2021", "2021"],
            ["2020", "2020"],
            ["2019", "20"],
            ["2018", "2018"],
            ["2017", "1"],
            ["2016", "2"],
            ["2015", "3"],
            ["2014", "4"],
            ["2013-2011", "5"],
            ["2010-2006", "6"],
            ["2005-2000", "7"],
            ["90年代", "8"],
            ["80年代", "9"],
            ["其他", "10"],
        ]],
        ["producer", "出品方", [
            ["出品", "-1"],
            ["腾讯出品", "1"],
            ["索尼", "2"],
            ["派拉蒙", "3"],
            ["迪士尼", "4"],
            ["环球", "5"],
            ["华谊", "6"],
            ["华纳", "7"],
            ["光线", "8"],
            ["BBC", "10"],
            ["20世纪影业", "11"],
            ["开心麻花", "12"],
        ]],
        ["characteristic", "院线/网络", [
            ["其他", "-1"],
            ["院线电影", "1"],
            ["网络电影", "2"],
            ["独播", "5"],
            ["原声", "8"],
            ["粤语", "9"],
            ["获奖佳片", "6"],
        ]],
    ],
    "qq_variety": [
        ["sort", "排序", [
            ["最热", "75"],
            ["最近更新", "23"],
            ["高分好评", "85"],
        ]],
        ["itype", "类型", [
            ["类型", "-1"],
            ["游戏", "10"],
            ["脱口秀", "2"],
            ["音乐舞台", "11"],
            ["情感", "12"],
            ["生活", "22"],
            ["职场", "20"],
            ["喜剧", "14"],
            ["美食", "19"],
            ["潮流运动", "21"],
            ["竞技", "24"],
            ["影视", "16"],
            ["电竞", "15"],
            ["推理", "25"],
            ["访谈", "3"],
            ["亲子", "17"],
            ["文化", "26"],
            ["互动", "23"],
            ["晚会", "6"],
            ["资讯", "7"],
        ]],
        ["ipay", "资费", [
            ["资费", "-1"],
            ["免费", "1"],
            ["会员", "6"],
        ]],
        ["exclusive", "自制/独播", [
            ["出品", "-1"],
            ["腾讯自制", "1"],
            ["独播", "2"],
        ]],
        ["iarea", "地区", [
            ["地区", "-1"],
            ["国内", "1"],
            ["海外", "2"],
        ]],
        ["iyear", "年份", [
            ["年份", "-1"],
            ["2026", "2026"],
            ["2025", "2025"],
            ["2024", "2024"],
            ["2023", "2023"],
            ["2022", "2022"],
            ["2021", "2021"],
            ["2020", "50"],
            ["2019", "7"],
            ["2018", "1"],
            ["2017", "2"],
            ["2016", "3"],
            ["2015", "4"],
            ["2014", "5"],
            ["2013", "6"],
            ["2012", "2012"],
            ["2011", "2011"],
            ["2010", "2010"],
            ["更早", "99"],
        ]],
    ],
    "qq_anime": [
        ["sort", "排序", [
            ["最热", "75"],
            ["最近更新", "23"],
            ["高分好评", "85"],
        ]],
        ["iarea", "地区", [
            ["地区", "-1"],
            ["内地", "1"],
            ["日本", "2"],
            ["欧美", "3"],
            ["其他", "4"],
        ]],
        ["ipay", "免费/VIP", [
            ["资费", "-1"],
            ["免费", "867"],
            ["会员", "6"],
            ["限免", "3300"],
        ]],
        ["itype", "类型", [
            ["类型", "-1"],
            ["玄幻", "9"],
            ["科幻", "4"],
            ["奇幻", "21"],
            ["武侠", "13"],
            ["仙侠", "23"],
            ["都市", "24"],
            ["恋爱", "7"],
            ["搞笑", "1"],
            ["冒险", "2"],
            ["悬疑", "17"],
            ["竞技", "20"],
            ["日常", "15"],
            ["真人", "18"],
            ["治愈", "25"],
            ["游戏", "26"],
            ["异能", "27"],
            ["历史", "19"],
            ["古风", "28"],
            ["智斗", "29"],
            ["恐怖", "30"],
            ["美食", "31"],
            ["音乐", "32"],
            ["其他", "12"],
        ]],
        ["iyear", "年份", [
            ["年份", "-1"],
            ["2026", "2026"],
            ["2025", "2025"],
            ["2024", "2024"],
            ["2023", "2023"],
            ["2022", "2022"],
            ["2021", "2021"],
            ["2020", "50"],
            ["2019", "11"],
            ["2018", "2018"],
            ["2017", "2017"],
            ["2016", "1"],
            ["2015", "2"],
            ["2014", "3"],
            ["2013", "4"],
            ["2012", "5"],
            ["2011", "6"],
            ["00年代", "7"],
            ["90年代", "8"],
            ["80年代", "9"],
            ["更早", "10"],
        ]],
        ["anime_status", "连载/完结", [
            ["状态", "-1"],
            ["即将上线", "46"],
            ["更新中", "44"],
            ["已完结", "45"],
        ]],
        ["item", "3D/2D", [
            ["画风", "1"],
            ["3D动画", "2"],
            ["2D动画", "3"],
            ["特摄", "4"],
            ["其他", "5"],
        ]],
    ],
    "qq_docu": [
        ["sort", "排序", [
            ["最热", "75"],
            ["最新", "74"],
            ["高分好评", "85"],
        ]],
        ["itrailer", "出品机构", [
            ["出品", "-1"],
            ["腾讯出品", "15"],
            ["央视", "8"],
            ["BBC", "1"],
            ["国家地理", "4"],
            ["探索频道", "3174"],
            ["HBO", "3175"],
            ["NHK", "2"],
            ["ITV", "3530"],
            ["历史频道", "7"],
        ]],
        ["itype", "分类", [
            ["类型", "-1"],
            ["自然", "4"],
            ["美食", "10"],
            ["社会", "3"],
            ["人文", "6"],
            ["历史", "1"],
            ["军事", "2"],
            ["科技", "8"],
            ["财经", "14"],
            ["探险", "15"],
            ["罪案", "7"],
            ["竞技", "12"],
            ["旅游", "11"],
        ]],
        ["iregion", "地区", [
            ["地区", "0"],
            ["国内", "1"],
            ["国外", "2"],
        ]],
        ["pay", "资费", [
            ["资费", "-1"],
            ["免费", "1"],
            ["会员", "2"],
            ["限免", "3"],
        ]],
        ["iyear", "年份", [
            ["年份", "-1"],
            ["2026", "2026"],
            ["2025", "2025"],
            ["2024", "1"],
            ["2023", "2"],
            ["2022", "3"],
            ["2021", "4"],
            ["2020", "5"],
            ["2019-2015", "6"],
            ["2014-2010", "7"],
            ["2009-2005", "8"],
            ["更早", "9"],
        ]],
    ],
}


class _UpstreamError(RuntimeError):
    def __init__(self, message, status=0, payload=None):
        RuntimeError.__init__(self, message)
        self.status = status
        self.payload = payload


def _clean(value):
    text = str(value or "")
    text = re.sub(r"<[^>]*>", " ", text)
    text = unescape(text)
    return re.sub(r"\s+", " ", text).strip()


def _clean_name(value):
    text = _clean(value).replace("$", " ").replace("#", " ")
    return re.sub(r"\s+", " ", text).strip()


def _https_url(url):
    text = str(url or "").strip()
    if text.startswith("//"):
        text = "https:" + text
    if text.startswith("http://"):
        text = "https://" + text[7:]
    return text


def _make_id(platform, page_url, title, poster):
    parts = [
        platform,
        quote(str(page_url or ""), safe=""),
        quote(str(title or ""), safe=""),
        quote(str(poster or ""), safe="")
    ]
    return "@@".join(parts)


def _parse_id(video_id):
    parts = str(video_id or "").split("@@")
    if len(parts) < 2:
        return None
    try:
        url = unquote(parts[1] or "")
        title = unquote(parts[2]) if len(parts) > 2 else ""
        poster = unquote(parts[3]) if len(parts) > 3 else ""
    except Exception:
        return None
    if not url.startswith("http"):
        return None
    return {
        "platform": parts[0],
        "url": url,
        "title": title,
        "poster": poster
    }


def _platform_name(platform):
    names = {
        "iqiyi": "爱奇艺",
        "mgtv": "芒果TV",
        "bili": "B站",
        "youku": "优酷",
        "migu": "咪咕",
        "qq": "腾讯视频"
    }
    return names.get(platform) or "官方站"


def _play_lines(platform):
    lines = [
        ("aibox", "官方线"),
        ("789", "789备线"),
        ("wsyzy", "云库备线")
    ]
    if platform == "mgtv":
        return lines[1:]
    return lines


def _via_for_flag(flag, platform):
    for via, name in _play_lines(platform):
        if flag == name or flag == via:
            return via
    return "auto"


def _episode_value(ep_url, title, ep_index, ep_name):
    return "@@".join([
        quote(ep_url, safe=""),
        quote(title or "", safe=""),
        str(ep_index or 1),
        quote(ep_name or "", safe="")
    ])


def _resolve_url(relay, page_url, via, title, ep_index, ep_name):
    url = "%s/resolve?url=%s&via=%s" % (
        relay,
        quote(page_url, safe=""),
        quote(via or "auto", safe="")
    )
    if title:
        url += "&title=" + quote(title, safe="")
    if ep_index:
        url += "&ep=" + quote(str(ep_index), safe="")
    if ep_name:
        url += "&epname=" + quote(ep_name, safe="")
    return url


def _card(platform, page_url, title, poster, remarks):
    return {
        "vod_id": _make_id(platform, page_url, title, poster),
        "vod_name": _clean(title),
        "vod_pic": _https_url(poster),
        "vod_remarks": _clean(remarks),
        "style": {
            "type": "rect",
            "ratio": 0.75
        }
    }


class Spider(BaseSpider):
    def __init__(self):
        super(Spider, self).__init__()
        self.siteUrl = DEFAULT_RELAY
        self.options = {}
        self.youku_cache = {}

    def init(self, extend=""):
        self.options = {}
        self.siteUrl = DEFAULT_RELAY
        if isinstance(extend, dict):
            self.options = extend
        elif extend:
            text = str(extend).strip()
            if text.startswith("http"):
                self.options = {"relay": text}
            else:
                try:
                    parsed = json.loads(text)
                except Exception:
                    parsed = {}
                self.options = parsed if isinstance(parsed, dict) else {}
        relay = str(self.options.get("relay") or "").strip()
        if re.match(r"^https?://\S+$", relay):
            self.siteUrl = relay.rstrip("/")
        return None

    def isVideoFormat(self, url):
        path = str(url or "").split("?")[0].lower()
        return path.endswith(
            (".m3u8", ".mp4", ".mpd", ".mkv", ".flv", ".ts")
        )

    def manualVideoCheck(self):
        return False

    def destroy(self):
        self.options = {}
        self.youku_cache = {}
        return None

    def _headers(self, accept):
        return {
            "User-Agent": UA,
            "Accept": accept,
            "Accept-Language": "zh-CN,zh;q=0.9"
        }

    def _request(self, url, accept, method="GET", body=None, extra=None):
        headers = self._headers(accept)
        if extra:
            headers.update(extra)
        options = {
            "headers": headers,
            "timeout": TIMEOUT_MS
        }
        if method == "POST":
            options["method"] = "POST"
            options["postType"] = "json"
            options["data"] = body
        resp = self.net.req(url, options)
        if resp.get("error"):
            raise RuntimeError(str(resp.get("error")))
        return resp

    def _content_text(self, resp):
        content = resp.get("content") or ""
        if isinstance(content, bytes):
            return content.decode("utf-8", "ignore")
        return str(content)

    def _fetch_json(self, url, method="GET", body=None, extra=None):
        resp = self._request(
            url,
            "application/json,text/plain,*/*",
            method,
            body,
            extra
        )
        return self._json_from_resp(resp, url)

    def _json_from_resp(self, resp, url):
        if resp.get("error"):
            raise RuntimeError(str(resp.get("error")))
        code = resp.get("code") or 0
        text = self._content_text(resp)
        try:
            data = json.loads(text)
        except Exception:
            data = None
        if code < 200 or code >= 300:
            message = ""
            if isinstance(data, dict):
                error = data.get("error")
                if isinstance(error, dict) and error.get("message"):
                    message = str(error.get("message"))
            raise _UpstreamError(
                message or ("请求失败 HTTP %s" % code),
                code,
                data
            )
        if not isinstance(data, dict):
            raise RuntimeError("响应不是 JSON: " + url)
        return data

    def _fetch_text(self, url):
        resp = self._request(
            url,
            "text/html,application/xhtml+xml,*/*"
        )
        code = resp.get("code") or 0
        if code < 200 or code >= 300:
            raise _UpstreamError("请求失败 HTTP %s" % code, code)
        return self._content_text(resp)

    def _page_num(self, pg):
        try:
            page = int(pg)
        except Exception:
            page = 1
        if page < 1:
            page = 1
        return page

    def _page_result(self, items, page, raw_count, has_next, exact=0):
        if exact and exact > 0:
            pagecount = -(-exact // PAGE_SIZE)
            if pagecount < 1:
                pagecount = 1
            return {
                "list": items,
                "page": page,
                "pagecount": pagecount,
                "limit": PAGE_SIZE,
                "total": exact
            }
        if not items and not raw_count:
            return {
                "list": [],
                "page": page,
                "pagecount": 1,
                "limit": PAGE_SIZE,
                "total": 0
            }
        if has_next or (has_next is None and raw_count >= PAGE_SIZE):
            return {
                "list": items,
                "page": page,
                "pagecount": page + 1,
                "limit": PAGE_SIZE,
                "total": page * PAGE_SIZE
            }
        total = (page - 1) * PAGE_SIZE + len(items)
        return {
            "list": items,
            "page": page,
            "pagecount": page if total else 1,
            "limit": PAGE_SIZE,
            "total": total
        }

    def _iqiyi_category(self, channel_id, page):
        url = (
            "https://pcw-api.iqiyi.com/search/recommend/list"
            "?channel_id=%s&data_type=1&mode=24&page_id=%s&ret_num=30"
            % (channel_id, page)
        )
        data = self._fetch_json(url)
        if data.get("code") != "A00000":
            raise RuntimeError(
                "爱奇艺目录接口异常: %s"
                % (data.get("code") or "无业务码")
            )
        payload = data.get("data") or {}
        rows = payload.get("list") or []
        items = []
        for row in rows:
            row = row or {}
            play_url = _https_url(row.get("playUrl") or "")
            title = _clean(row.get("name") or row.get("title") or "")
            if not play_url or not title:
                continue
            remarks = "爱奇艺"
            if row.get("latestOrder") and row.get("videoCount"):
                remarks += " · 更新至%s/%s集" % (
                    row.get("latestOrder"),
                    row.get("videoCount")
                )
            elif row.get("focus"):
                remarks += " · " + _clean(row.get("focus"))
            items.append(_card(
                "iqiyi",
                play_url,
                title,
                row.get("imageUrl") or "",
                remarks
            ))
        has_next = False
        try:
            has_next = int(payload.get("has_next") or 0) == 1
        except Exception:
            has_next = False
        return self._page_result(items, page, len(rows), has_next)

    def _mgtv_category(self, channel_id, page):
        url = (
            "https://pianku.api.mgtv.com/rider/list/pcweb/v3"
            "?allowedRC=1&platform=pcweb&channelId=%s&pn=%s"
            "&pc=30&hudong=1&_support=10000000"
            % (channel_id, page)
        )
        data = self._fetch_json(url)
        try:
            code = int(data.get("code") or 0)
        except Exception:
            code = 0
        if code != 200:
            raise RuntimeError(
                "芒果目录接口异常: %s"
                % (data.get("code") or "无业务码")
            )
        payload = data.get("data") or {}
        rows = payload.get("hitDocs") or []
        items = []
        for row in rows:
            row = row or {}
            if not row.get("clipId") or not row.get("playPartId"):
                continue
            play_url = "https://www.mgtv.com/b/%s/%s.html" % (
                row.get("clipId"),
                row.get("playPartId")
            )
            title = _clean(row.get("title") or "")
            if not title:
                continue
            remarks = "芒果TV"
            if row.get("updateInfo"):
                remarks += " · " + _clean(row.get("updateInfo"))
            items.append(_card(
                "mgtv",
                play_url,
                title,
                row.get("img") or row.get("imgUrlH") or "",
                remarks
            ))
        return self._page_result(
            items,
            page,
            len(rows),
            bool(payload.get("hasMore"))
        )

    def _bili_category(self, season_type, page):
        url = (
            "https://api.bilibili.com/pgc/season/index/result"
            "?season_type=%s&page=%s&pagesize=30&order=3"
            "&sort=0&st=1&type=1"
            % (season_type, page)
        )
        data = self._fetch_json(url)
        try:
            code = int(data.get("code"))
        except Exception:
            code = -1
        if code != 0:
            raise RuntimeError(
                "B站目录接口异常: %s"
                % (data.get("message") or "无业务码")
            )
        payload = data.get("data") or {}
        rows = payload.get("list") or []
        items = []
        for row in rows:
            row = row or {}
            link = _https_url(row.get("link") or "").split("?")[0]
            title = _clean(row.get("title") or "")
            if not link or not title:
                continue
            remarks = "B站"
            if row.get("index_show"):
                remarks += " · " + _clean(row.get("index_show"))
            items.append(_card(
                "bili",
                link,
                title,
                row.get("cover") or "",
                remarks
            ))
        has_next = False
        try:
            has_next = int(payload.get("has_next") or 0) == 1
        except Exception:
            has_next = False
        try:
            total = int(payload.get("total") or 0)
        except Exception:
            total = 0
        return self._page_result(
            items,
            page,
            len(rows),
            has_next,
            total
        )

    def _qq_category(self, channel_id, page, extend):
        pairs = []
        seen_sort = False
        if isinstance(extend, dict):
            for key in extend:
                raw = extend.get(key)
                value = str("" if raw is None else raw).strip()
                if not value:
                    continue
                if not re.match(r"^[A-Za-z0-9_]+$", str(key)):
                    continue
                if not re.match(r"^-?[A-Za-z0-9_]+$", value):
                    continue
                if key == "sort":
                    seen_sort = True
                pairs.append("%s=%s" % (key, value))
        if not seen_sort:
            pairs.insert(0, "sort=75")
        body = {
            "page_params": {
                "channel_id": channel_id,
                "filter_params": "&".join(pairs),
                "page_type": "operation",
                "page_id": "channel_list"
            },
            "page_context": {
                "_ds_cli_6970df954e7a9803_poster_offset": str(
                    (page - 1) * PAGE_SIZE
                ),
                "_ds_cli_6970df954e7a9803_poster_size": str(PAGE_SIZE)
            }
        }
        url = (
            "https://pbaccess.video.qq.com/"
            "trpc.multi_vector_layout.mvl_controller."
            "MVLPageHTTPService/getMVLPage?&vversion_platform=2"
        )
        extra = {
            "Referer": "https://v.qq.com/",
            "Origin": "https://v.qq.com"
        }
        data = self._fetch_json(url, "POST", body, extra)
        try:
            ret = int(data.get("ret"))
        except Exception:
            ret = -1
        if ret != 0 or not data.get("data"):
            raise RuntimeError(
                "腾讯目录接口异常: %s"
                % (data.get("msg") or "无业务码")
            )
        payload = data.get("data") or {}
        modules = payload.get("modules") or {}
        normal = modules.get("normal") or {}
        cards = normal.get("cards") or []
        rows = []
        for entry in cards:
            children = (entry or {}).get("children_list") or {}
            poster_card = children.get("poster_card") or {}
            for row in poster_card.get("cards") or []:
                rows.append(row)
        items = []
        for row in rows:
            row = row or {}
            params = row.get("params") or {}
            cid = _clean(params.get("cid") or row.get("id") or "")
            title = _clean(params.get("title") or "")
            if not cid or not title:
                continue
            play_url = "https://v.qq.com/x/cover/%s.html" % cid
            first_vid = _clean(params.get("first_vid_in_set") or "")
            if first_vid:
                play_url = (
                    "https://v.qq.com/x/cover/%s/%s.html"
                    % (cid, first_vid)
                )
            remarks = "腾讯视频"
            note = _clean(
                params.get("timelong") or params.get("third_title") or ""
            )
            if note:
                remarks += " · " + note
            items.append(_card(
                "qq",
                play_url,
                title,
                params.get("new_pic_vt")
                or params.get("new_pic_hz")
                or "",
                remarks
            ))
        if not items and page == 1:
            raise RuntimeError("腾讯目录接口未返回卡片")
        return self._page_result(
            items,
            page,
            len(rows),
            bool(payload.get("has_next_page"))
        )

    def _collect_youku_cards(self, node, out):
        if isinstance(node, list):
            for child in node:
                self._collect_youku_cards(child, out)
            return
        if not isinstance(node, dict):
            return
        preview = node.get("previewInfo")
        if isinstance(preview, dict):
            if preview.get("videoId") and node.get("title"):
                out.append(node)
        for key in node:
            self._collect_youku_cards(node.get(key), out)

    def _youku_initial_data(self, html_text):
        root = etree.HTML(html_text) if html_text else None
        script_text = ""
        if root is not None:
            for script in root.xpath("//script"):
                text = "".join(script.itertext())
                if "window.__INITIAL_DATA__" in text:
                    script_text = text
                    break
        if not script_text:
            raise RuntimeError("优酷目录页结构异常")
        marker = script_text.find("window.__INITIAL_DATA__")
        start = script_text.find("=", marker) + 1
        if start <= 0:
            raise RuntimeError("优酷目录页结构异常")
        text = script_text[start:].strip()
        if text.endswith(";"):
            text = text[:-1]
        try:
            return json.loads(text.replace("undefined", "null"))
        except Exception:
            raise RuntimeError("优酷目录页解析失败")

    def _youku_category(self, slug, page):
        cached = self.youku_cache.get(slug)
        items = None
        if cached and time.time() - cached.get("at", 0) < 600:
            items = cached.get("list")
        else:
            html_text = self._fetch_text(
                "https://www.youku.com/ku/" + slug
            )
            data = self._youku_initial_data(html_text)
            rows = []
            self._collect_youku_cards(data, rows)
            items = []
            seen = {}
            for row in rows:
                action_value = str(row.get("action_value") or "")
                mark = row.get("mark") or {}
                mark_text = _clean(mark.get("text") or "")
                if not action_value or action_value in seen:
                    continue
                if mark_text == "广告" or mark_text == "预告":
                    continue
                if row.get("action_type") == "JUMP_TO_SHOW":
                    play_url = (
                        "https://www.youku.com/show_page/id_z%s.html"
                        % action_value
                    )
                elif row.get("action_type") == "JUMP_TO_VIDEO":
                    play_url = (
                        "https://v.youku.com/v_show/id_%s.html"
                        % action_value
                    )
                else:
                    continue
                seen[action_value] = True
                title = _clean(row.get("title") or "")
                if not title:
                    continue
                remarks = "优酷"
                note = _clean(row.get("lbTexts") or mark_text or "")
                if note:
                    remarks += " · " + note
                items.append(_card(
                    "youku",
                    play_url,
                    title,
                    row.get("img") or row.get("hImg") or "",
                    remarks
                ))
            if not items:
                raise RuntimeError("优酷目录页未返回卡片")
            self.youku_cache[slug] = {
                "at": time.time(),
                "list": items
            }
        pagecount = -(-len(items) // PAGE_SIZE)
        if pagecount < 1:
            pagecount = 1
        if page <= pagecount:
            page_items = items[
                (page - 1) * PAGE_SIZE:page * PAGE_SIZE
            ]
        else:
            page_items = []
        return {
            "list": page_items,
            "page": page,
            "pagecount": pagecount,
            "limit": PAGE_SIZE,
            "total": len(items)
        }

    def _youku_search(self, data):
        if data.get("message") != "success":
            raise RuntimeError(
                "优酷搜索接口异常: %s"
                % (data.get("message") or "无业务码")
            )
        components = data.get("pageComponentList") or []
        items = []
        for component in components:
            common = (component or {}).get("commonData")
            if not isinstance(common, dict):
                continue
            button = common.get("leftButtonDTO") or {}
            action = button.get("action") or {}
            play_url = _https_url(action.get("value") or "")
            title_dto = common.get("titleDTO") or {}
            title = _clean(title_dto.get("displayName") or "")
            if not play_url or not title:
                continue
            poster_dto = common.get("posterDTO") or {}
            poster = poster_dto.get("vThumbUrl") or ""
            remarks = _clean(common.get("sourceName") or "优酷")
            notice = _clean(
                common.get("stripeBottom")
                or common.get("updateNotice")
                or ""
            )
            if notice:
                remarks += " · " + notice
            platform = "official"
            if "youku.com" in play_url:
                platform = "youku"
            elif "miguvideo.com" in play_url:
                platform = "migu"
            elif "v.qq.com" in play_url:
                platform = "qq"
            elif "mgtv.com" in play_url:
                platform = "mgtv"
            elif "iqiyi.com" in play_url:
                platform = "iqiyi"
            elif "bilibili.com" in play_url:
                platform = "bili"
            items.append(_card(
                platform,
                play_url,
                title,
                poster,
                remarks
            ))
        return items

    def _iqiyi_search(self, data, keyword):
        payload = data.get("data") or {}
        try:
            code = int(payload.get("code"))
        except Exception:
            code = -1
        if code != 0:
            raise RuntimeError("爱奇艺搜索接口异常")
        docs = payload.get("docinfos") or []
        items = []
        for doc in docs:
            info = (doc or {}).get("albumDocInfo")
            if not isinstance(info, dict):
                continue
            if info.get("siteId") != "iqiyi":
                continue
            videos = info.get("videoinfos") or []
            play_url = ""
            if videos:
                play_url = _https_url(
                    (videos[0] or {}).get("itemLink") or ""
                )
            title = _clean(info.get("albumTitle") or "")
            if not play_url or not title:
                continue
            if keyword not in title:
                continue
            remarks = "爱奇艺"
            if info.get("itemTotalNumber"):
                remarks += " · %s集" % info.get("itemTotalNumber")
            items.append(_card(
                "iqiyi",
                play_url,
                title,
                info.get("albumVImage")
                or info.get("albumHImage")
                or "",
                remarks
            ))
        return items

    def _bili_search(self, data, keyword):
        try:
            code = int(data.get("code"))
        except Exception:
            code = -1
        if code != 0:
            raise RuntimeError(
                "B站搜索接口异常: %s"
                % (data.get("message") or "无业务码")
            )
        payload = data.get("data") or {}
        groups = payload.get("result") or []
        items = []
        for group in groups:
            group = group or {}
            rows = group.get("data") or []
            result_type = group.get("result_type")
            for row in rows:
                row = row or {}
                if result_type in ("media_bangumi", "media_ft"):
                    season_id = row.get("season_id") or row.get("media_id")
                    title = _clean(row.get("title") or "")
                    if not season_id or not title:
                        continue
                    link = (
                        "https://www.bilibili.com/bangumi/play/ss%s"
                        % season_id
                    )
                    remarks = "B站"
                    eps = row.get("eps") or []
                    if eps:
                        remarks += " · %s集" % len(eps)
                    items.append(_card(
                        "bili",
                        link,
                        title,
                        row.get("cover") or "",
                        remarks
                    ))
                elif result_type == "video":
                    bvid = row.get("bvid") or ""
                    title = _clean(row.get("title") or "")
                    if not bvid or not title:
                        continue
                    if keyword not in title:
                        continue
                    link = "https://www.bilibili.com/video/" + str(bvid)
                    remarks = "B站 · " + _clean(row.get("author") or "")
                    items.append(_card(
                        "bili",
                        link,
                        title,
                        row.get("pic") or "",
                        remarks
                    ))
        return items

    def _summary_element(self, value):
        text = _clean(value).replace("━", " ")
        text = text.replace("导演", "导·演")
        text = re.sub(r"已为您解析汇聚|已解析汇聚", " ", text)
        text = re.sub(
            r"共\s*\d+\s*(集|部|首|期|个片段)",
            " ",
            text
        )
        return re.sub(r"\s+", " ", text).strip()

    def _summary_banned(self, body):
        if re.search(
            r"已为您解析汇聚|已解析汇聚|共\s*\d+\s*(集|部|首|期|个片段)",
            body
        ):
            return True
        if re.match(r"^导演[:：]", body):
            return True
        if "━" in body:
            return True
        if "\r" in body or "\n" in body:
            return True
        return False

    def _build_summary(self, title, platform):
        elements = []
        note = "备线可播" if platform == "mgtv" else "多线备援"
        parts = [title, _platform_name(platform), "官方聚合", note]
        for part in parts:
            element = self._summary_element(part)
            if element:
                elements.append(element)
        body = ""
        while elements:
            joined = " · ".join(elements)
            if not self._summary_banned(joined):
                body = joined
                break
            elements.pop()
        separator = ""
        for _index in range(28):
            separator += "━"
        lines = [
            "🦋 蝴蝶影视交流群: @tvshare23",
            "当前主站: " + self.siteUrl,
            separator
        ]
        if body:
            lines.append(body)
        return "\n".join(lines)

    def _require_relay(self):
        if not self.siteUrl:
            raise RuntimeError(
                "未配置中继地址：请先按 README 部署自己的 "
                "Cloudflare Worker 中继，再把地址填进站点 "
                "ext 的 relay 字段"
            )
        return None

    def homeContent(self, filter):
        classes = []
        for category in CATEGORIES:
            classes.append({
                "type_id": category[0],
                "type_name": category[1]
            })
        result = {"class": classes}
        if filter:
            filters = {}
            for tid in QQ_OPTIONS:
                items = []
                for group in QQ_OPTIONS[tid]:
                    values = []
                    for option in group[2]:
                        values.append({
                            "n": option[0],
                            "v": option[1]
                        })
                    items.append({
                        "key": group[0],
                        "name": group[1],
                        "value": values,
                        "init": values[0]["v"] if values else ""
                    })
                filters[tid] = items
            result["filters"] = filters
        return result

    def homeVideoContent(self):
        result = self._iqiyi_category("2", 1)
        return {"list": result.get("list") or []}

    def categoryContent(self, tid, pg, filter, extend):
        page = self._page_num(pg)
        tid = str(tid or "")
        if tid in IQIYI_CHANNELS:
            return self._iqiyi_category(IQIYI_CHANNELS[tid], page)
        if tid in MGTV_CHANNELS:
            return self._mgtv_category(MGTV_CHANNELS[tid], page)
        if tid in BILI_TYPES:
            return self._bili_category(BILI_TYPES[tid], page)
        if tid in QQ_CHANNELS:
            return self._qq_category(QQ_CHANNELS[tid], page, extend)
        if tid in YOUKU_SLUGS:
            return self._youku_category(YOUKU_SLUGS[tid], page)
        return {
            "list": [],
            "page": page,
            "pagecount": 1,
            "limit": 20,
            "total": 0,
            "msg": "未找到该分类"
        }

    def _youku_show_first_video(self, page_url):
        html_text = self._fetch_text(page_url)
        root = etree.HTML(html_text) if html_text else None
        found = ""
        if root is not None:
            for element in root.iter():
                texts = []
                for attr_value in element.attrib.values():
                    texts.append(str(attr_value))
                if element.text:
                    texts.append(str(element.text))
                if element.tail:
                    texts.append(str(element.tail))
                for text in texts:
                    match = re.search(
                        r"v_show/id_([A-Za-z0-9=_-]+)\.html",
                        text
                    )
                    if match:
                        found = match.group(1)
                        break
                if found:
                    break
        if not found:
            raise RuntimeError("优酷正片页解析失败")
        return "https://v.youku.com/v_show/id_%s.html" % found

    def _detail(self, video_id):
        parsed = _parse_id(video_id)
        if not parsed:
            raise ValueError("未找到该内容: " + str(video_id or ""))
        title = parsed.get("title") or _platform_name(
            parsed.get("platform")
        )
        poster = parsed.get("poster") or ""
        page_url = parsed.get("url") or ""
        if "youku.com/show_page/" in page_url:
            page_url = self._youku_show_first_video(page_url)
        episodes = []
        relay_error = None
        try:
            url = "%s/episodes?url=%s" % (
                self.siteUrl,
                quote(page_url, safe="")
            )
            data = self._fetch_json(url)
            if data.get("title"):
                title = _clean(data.get("title")) or title
            if data.get("poster_url"):
                poster = _https_url(data.get("poster_url"))
            rows = data.get("episodes") or []
            for index in range(len(rows)):
                row = rows[index] or {}
                ep_url = _https_url(row.get("url") or "")
                if not ep_url:
                    continue
                ep_name = _clean_name(
                    row.get("label")
                    or row.get("title")
                    or ("第%s集" % (index + 1))
                )
                if not ep_name:
                    ep_name = "第%s集" % (index + 1)
                episodes.append(
                    ep_name + "$" + _episode_value(
                        ep_url,
                        title,
                        len(episodes) + 1,
                        ep_name
                    )
                )
        except Exception as error:
            relay_error = error
        if not episodes:
            code = ""
            payload = getattr(relay_error, "payload", None)
            if isinstance(payload, dict):
                error_data = payload.get("error")
                if isinstance(error_data, dict):
                    code = str(error_data.get("code") or "")
            if code == "upstream_error" or (
                relay_error is None
                and parsed.get("platform") == "youku"
            ):
                probe = None
                try:
                    probe_url = _resolve_url(
                        self.siteUrl,
                        page_url,
                        "auto",
                        title,
                        1,
                        _clean_name(title)
                    )
                    probe = self._fetch_json(probe_url)
                except Exception:
                    probe = None
                if not probe or not probe.get("ok") or not probe.get("url"):
                    if relay_error is not None:
                        raise relay_error
                    raise RuntimeError("选集接口未返回剧集")
            elif relay_error is None or code != "invalid":
                if relay_error is not None:
                    raise relay_error
                raise RuntimeError("选集接口未返回剧集")
            episodes.append(
                _clean_name(title) + "$" + _episode_value(
                    page_url,
                    title,
                    1,
                    _clean_name(title)
                )
            )
        poster = _https_url(poster)
        vod = {
            "vod_id": video_id,
            "vod_name": title,
            "vod_pic": poster,
            "vod_bg": poster,
            "vod_background": poster,
            "vod_banner": poster,
            "type_name": _platform_name(parsed.get("platform")),
            "vod_year": "",
            "vod_area": "",
            "vod_director": "",
            "vod_actor": "",
            "vod_remarks": _platform_name(parsed.get("platform")),
            "vod_content": self._build_summary(
                title,
                parsed.get("platform")
            ),
            "vod_play_from": "$$$".join(
                name for via, name in _play_lines(parsed.get("platform"))
            ),
            "vod_play_url": "$$$".join(
                "#".join(episodes)
                for via, name in _play_lines(parsed.get("platform"))
            ),
            "style": {
                "type": "rect",
                "ratio": 0.75
            }
        }
        return {"list": [vod]}

    def detailContent(self, ids):
        if not ids:
            return {"list": []}
        try:
            self._require_relay()
        except Exception as error:
            return {"list": [], "msg": str(error)}
        try:
            responses = [self._detail(video_id) for video_id in ids]
        except Exception as error:
            return {"list": [], "msg": str(error)}
        merged = []
        for response in responses:
            merged.extend(response.get("list") or [])
        result = dict(responses[0])
        result["list"] = merged
        return result

    def searchContent(self, key, quick, pg="1"):
        keyword = _clean(key)
        page = self._page_num(pg)
        if not keyword:
            return {
                "list": [],
                "page": page,
                "pagecount": 1,
                "limit": 20,
                "total": 0,
                "msg": "未找到相关内容"
            }
        urls = [
            "https://search.youku.com/api/search?keyword=%s&pg=%s"
            % (quote(keyword, safe=""), page),
            "https://search.video.iqiyi.com/o?if=html5&key=%s"
            "&pageNum=%s&pageSize=20"
            % (quote(keyword, safe=""), page),
            "https://api.bilibili.com/x/web-interface/search/all/v2"
            "?keyword=%s&page=%s"
            % (quote(keyword, safe=""), page)
        ]
        parsers = [
            lambda data: self._youku_search(data),
            lambda data: self._iqiyi_search(data, keyword),
            lambda data: self._bili_search(data, keyword)
        ]
        requests = []
        for url in urls:
            requests.append({
                "url": url,
                "options": {
                    "headers": self._headers(
                        "application/json,text/plain,*/*"
                    ),
                    "timeout": TIMEOUT_MS
                }
            })
        responses = None
        try:
            responses = self.net.batch(requests, 3)
        except Exception:
            responses = None
        merged = []
        seen = {}
        failures = 0
        last_error = None
        for index in range(len(urls)):
            try:
                if responses is not None:
                    data = self._json_from_resp(
                        responses[index],
                        urls[index]
                    )
                else:
                    data = self._fetch_json(urls[index])
                rows = parsers[index](data)
            except Exception as error:
                failures += 1
                last_error = error
                continue
            for row in rows:
                vod_id = row.get("vod_id")
                if vod_id in seen:
                    continue
                seen[vod_id] = True
                merged.append(row)
        if not merged and failures and last_error is not None:
            raise last_error
        limit = len(merged) if merged else 20
        if merged and len(merged) >= 15:
            result = {
                "list": merged,
                "page": page,
                "pagecount": page + 1,
                "limit": limit,
                "total": page * limit
            }
        elif merged:
            result = {
                "list": merged,
                "page": page,
                "pagecount": page,
                "limit": limit,
                "total": (page - 1) * limit + len(merged)
            }
        else:
            result = {
                "list": [],
                "page": page,
                "pagecount": 1,
                "limit": 20,
                "total": 0,
                "msg": "未找到相关内容"
            }
        return result

    def playerContent(self, flag, id, vipFlags):
        self._require_relay()
        if not isinstance(vipFlags, list):
            vipFlags = []
        parts = str(id or "").split("@@")
        try:
            page_url = unquote(parts[0] if parts else "")
            title = unquote(parts[1]) if len(parts) > 1 else ""
            ep_index = parts[2] if len(parts) > 2 else ""
            ep_name = unquote(parts[3]) if len(parts) > 3 else ""
        except Exception:
            page_url = str(id or "")
            title = ""
            ep_index = ""
            ep_name = ""
        if not page_url.startswith("http"):
            raise RuntimeError("播放地址无效")
        platform = "mgtv" if "mgtv.com" in page_url else ""
        via = _via_for_flag(str(flag or ""), platform)
        url = _resolve_url(
            self.siteUrl,
            page_url,
            via,
            title,
            ep_index,
            ep_name
        )
        try:
            data = self._fetch_json(url)
        except Exception as error:
            # 蜂蜜 8s 超时可能盖住整条降级链：中继 waitUntil 跑完后
            # 写结果/负缓存，重试一次秒回成功或明确失败文案。
            # 中继明确报错（带 payload）不重试。
            if getattr(error, "payload", None):
                raise
            time.sleep(4)
            data = self._fetch_json(url)
        if not data.get("ok") or not data.get("url"):
            message = "解析失败，该片源当前不可播"
            error_data = data.get("error")
            if isinstance(error_data, dict) and error_data.get("message"):
                message = str(error_data.get("message"))
            raise RuntimeError(message)
        play_url = str(data.get("url") or "")
        path = play_url.split("?")[0].lower()
        if not path.endswith((".m3u8", ".mp4")):
            separator = "&" if "?" in play_url else "?"
            if data.get("kind") == "mp4":
                play_url = play_url + separator + "format=.mp4"
            else:
                play_url = play_url + separator + "format=.m3u8"
        return {
            "parse": 0,
            "url": play_url,
            "header": {
                "User-Agent": UA
            }
        }

    def liveContent(self, url=""):
        return ""

    def action(self, action):
        return {"msg": "ok"}

    def proxy(self, params):
        return [404, "text/plain; charset=utf-8", "Proxy not configured"]

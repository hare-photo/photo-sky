// ================================================================
// 星空撮影の適合度判定（純粋な計算だけ。画面や通信には触れない）
//   入力：その時刻の気象と天文の数値 → 出力：スコア（0〜100）・足切り理由・注意フラグ
//   ブラウザでは <script src="star.js"> で読み込み、window.StarScore として使う。
//   テストは tests/star_test.js（macOS の JavaScript で実行）。
// ================================================================
(function (root) {
  "use strict";

  const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
  // a で 1、b で 0 になる直線（a > b でも a < b でも使える）
  const ramp = (x, a, b) => clamp((x - b) / (a - b));

  // ---- 補完：露点温度（Magnus 式）----
  // 予報に露点がないときは、気温（℃）と相対湿度（%）から近似する
  function dewPointMagnus(tempC, rh) {
    if (tempC == null || rh == null || rh <= 0) return null;
    const a = 17.62, b = 243.12;
    const g = Math.log(rh / 100) + (a * tempC) / (b + tempC);
    return (b * g) / (a - g);
  }

  // ---- 光害（拡張ポイント）----
  // いまは位置ごとの空の明るさデータを持っていないので null を返す。
  // 将来、ボートル指数（1〜9）や SQM 値（等級/平方秒角）を取れるようになったら、
  // StarScore.setLightPollutionProvider((lat, lon) => ({ bortle: 3 })) のように差し替える。
  let lightPollutionProvider = () => null;

  // ---- Step 1：足切り（当てはまれば撮影不向き・スコア上限20点）----
  const CUT = { sunAlt: -18, cloud: 30, pop: 10, moonAlt: 0, moonIllum: 0.30 };
  const NG_CAP = 20;
  function cutReasons(x) {
    const r = [];
    if (x.sunAlt > CUT.sunAlt) r.push("sky");                                   // 天文薄明が終わっていない
    if (x.cloud > CUT.cloud || (x.pop != null && x.pop > CUT.pop)) r.push("weather");   // 悪天候
    if (x.moonAlt >= CUT.moonAlt && x.moonIllum > CUT.moonIllum) r.push("moon");   // 強い月明かり
    return r;
  }

  // ---- Step 2：7項目の点（それぞれ 0〜1）----
  // 重み：月明かり・雲（最重視）25、透明度・光害 15、暗さ・風・結露 10（合計を100に割り直して点にする）
  //   光害は、街なかでは天の川がほぼ見えないため、他の項目と同じくらい効くよう15にしている
  const WEIGHTS = { moon: 25, cloud: 25, dark: 10, clarity: 15, wind: 10, dew: 10, light: 15 };

  // 1. 月明かり：沈んでいる、または照度10%以下なら満点。
  //    それより明るいと減点し、月が高いほど減点を大きくする（低い月は大気で弱まるため）
  function scoreMoon(x) {
    if (x.moonAlt < 0 || x.moonIllum <= 0.10) return 1;
    const bright = clamp((x.moonIllum - 0.10) / 0.60);
    const height = clamp(0.5 + x.moonAlt / 60);
    return clamp(1 - bright * height);
  }
  // 2. 雲：全雲量10%以下で満点、30%で0。上層雲は15%未満なら減点なし、15〜20%は少し、20%以上は大きく減点
  function scoreCloud(x) {
    let s = ramp(x.cloud, 10, 30);
    const hi = x.high;
    if (hi != null) {
      if (hi >= 20) s *= 0.9 - 0.5 * clamp((hi - 20) / 40);
      else if (hi >= 15) s *= 0.9;
    }
    return clamp(s);
  }
  // 3. 空の暗さ：太陽高度 -18度以下で満点、-12度で0.3、それより上は0
  function scoreDark(x) {
    if (x.sunAlt <= -18) return 1;
    if (x.sunAlt <= -12) return 0.3 + 0.7 * ramp(x.sunAlt, -18, -12);
    return 0;
  }
  // 4. 大気の透明度：視程（20km以上で満点、5km以下で0）と湿度（40〜70%が理想、80%超は大きく減点）
  //    片方しかないときは、ある方だけで決める
  function scoreClarity(x) {
    const parts = [];
    if (x.visibilityKm != null) parts.push(ramp(x.visibilityKm, 20, 5));
    if (x.rh != null) {
      let h;
      if (x.rh < 40) h = 0.95;                          // 乾燥しすぎは問題になりにくいが、理想の範囲よりわずかに下げる
      else if (x.rh <= 70) h = 1;
      else if (x.rh <= 80) h = 1 - 0.3 * (x.rh - 70) / 10;
      else h = 0.7 - 0.5 * clamp((x.rh - 80) / 20);     // 80%超：霞・散乱リスク
      parts.push(h);
    }
    return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : null;
  }
  // 5. 風：地上 0〜3m/s で満点、5m/s で0.6、10m/s で0。
  //    上空300hPa付近の風（ジェット気流）が強いと星がまたたいて（シーイング悪化）細部が甘くなるので、取れれば掛け合わせる
  function scoreWind(x) {
    if (x.wind == null) return null;
    let s = x.wind <= 3 ? 1 : x.wind <= 5 ? 1 - 0.4 * (x.wind - 3) / 2 : 0.6 * ramp(x.wind, 5, 10);
    if (x.wind300 != null) s *= 1 - 0.4 * clamp((x.wind300 - 30) / 40);   // 30m/s まで影響なし、70m/s で 0.6 倍
    return clamp(s);
  }
  // 6. 結露：気温と露点の差が3℃以上で満点、0℃で0
  function scoreDew(x) {
    const dew = x.dewPoint != null ? x.dewPoint : dewPointMagnus(x.temp, x.rh);
    if (x.temp == null || dew == null) return null;
    return ramp(x.temp - dew, 3, 0);
  }
  // 7. 光害：ボートル 1〜3 か SQM 21.5 以上で満点（データがなければ null＝評価から外す）
  //    score（0〜1）を直接渡すこともできる（ページでは「空の暗さ」の4段階を点に置き換えて渡している）
  function scoreLight(x) {
    const lp = x.lightPollution;
    if (!lp) return null;
    if (lp.score != null) return clamp(lp.score);
    if (lp.sqm != null) return ramp(lp.sqm, 21.5, 18);
    if (lp.bortle != null) return lp.bortle <= 3 ? 1 : ramp(lp.bortle, 3, 9);
    return null;
  }

  // ---- 総合スコア ----
  // 取れない項目（null）は外し、残りの項目の重みで割り直す（＝重みの再配分）
  function score(input) {
    const x = { ...input };
    if (x.dewPoint == null) x.dewPoint = dewPointMagnus(x.temp, x.rh);
    if (x.lightPollution === undefined) x.lightPollution = lightPollutionProvider(x.lat, x.lon);
    const items = {
      moon: scoreMoon(x), cloud: scoreCloud(x), dark: scoreDark(x), clarity: scoreClarity(x),
      wind: scoreWind(x), dew: scoreDew(x), light: scoreLight(x),
    };
    let sum = 0, wsum = 0;
    for (const [k, v] of Object.entries(items)) if (v != null) { sum += WEIGHTS[k] * v; wsum += WEIGHTS[k]; }
    let total = wsum ? Math.round((100 * sum) / wsum) : 0;
    // 街明かりが強い場所は、ほかの条件が良くても上限をかける（cap を渡したとき）
    if (x.lightPollution && x.lightPollution.cap != null) total = Math.min(total, x.lightPollution.cap);
    const ng = cutReasons(x);
    if (ng.length) total = Math.min(total, NG_CAP);
    return { score: total, ng, items, flags: flags(x) };
  }

  // ---- Step 3：注意フラグ ----
  function flags(x) {
    const dew = x.dewPoint != null ? x.dewPoint : dewPointMagnus(x.temp, x.rh);
    return {
      milkyWay: x.sunAlt <= -18 && (x.moonAlt < 0 || x.moonIllum <= 0.10) && x.cloud <= 15,
      thinCloud: x.cloud <= 20 && x.high != null && x.high >= 20,
      dew: x.temp != null && dew != null && x.temp - dew <= 2,
      wind: x.wind != null && x.wind >= 5,
    };
  }

  // ---- ベストタイム：条件を満たす時刻が続く区間をまとめる ----
  // samples：[{ t: Date または数値, ...score の結果 }] を時刻順に。step はサンプルの間隔（ミリ秒）
  function runs(samples, test, step) {
    const out = [];
    let cur = null;
    for (const s of samples) {
      const t = +s.t;
      if (test(s)) {
        if (cur && t - cur.end <= step) cur.end = t;
        else { cur = { start: t, end: t }; out.push(cur); }
      } else cur = null;
    }
    // 区間の終わりは、最後のサンプルの次の区切りまで
    return out.map((r) => ({ start: new Date(r.start), end: new Date(r.end + step) }));
  }

  // ---- 天の川の位置（銀河の座標 → 空の方角・高さ）----
  // 天の川は「銀河面」（銀緯0度）に沿った帯。中心部（いて座の方向）は銀経0度。
  // 銀河の座標 → 赤道座標（J2000）→ その時刻・場所の方角（北0度・東90度）と高さ
  const RAD = Math.PI / 180;
  const GP = { ra: 192.85948, dec: 27.12825, lncp: 122.93192 };
  function galToEq(l, b) {
    const sd = Math.sin(GP.dec * RAD) * Math.sin(b * RAD) + Math.cos(GP.dec * RAD) * Math.cos(b * RAD) * Math.cos((GP.lncp - l) * RAD);
    const dec = Math.asin(sd);
    const y = Math.cos(b * RAD) * Math.sin((GP.lncp - l) * RAD);
    const x = Math.cos(GP.dec * RAD) * Math.sin(b * RAD) - Math.sin(GP.dec * RAD) * Math.cos(b * RAD) * Math.cos((GP.lncp - l) * RAD);
    return { ra: (GP.ra + Math.atan2(y, x) / RAD + 360) % 360, dec: dec / RAD };
  }
  function altAz(ra, dec, t, lat, lon) {
    const jd = +t / 86400000 + 2440587.5;
    const lst = (280.46061837 + 360.98564736629 * (jd - 2451545.0) + lon) % 360;
    const H = (lst - ra) * RAD, d = dec * RAD, p = lat * RAD;
    const alt = Math.asin(Math.sin(p) * Math.sin(d) + Math.cos(p) * Math.cos(d) * Math.cos(H)) / RAD;
    const az = (Math.atan2(-Math.cos(d) * Math.sin(H), Math.sin(d) * Math.cos(p) - Math.cos(d) * Math.cos(H) * Math.sin(p)) / RAD + 360) % 360;
    return { alt, az };
  }
  // ある時刻の天の川：中心部の方角と高さ、帯がいちばん高い所、帯が地平線と交わる2つの方角
  function milkyWay(t, lat, lon) {
    const c = galToEq(0, 0), center = altAz(c.ra, c.dec, t, lat, lon);
    const pts = [];
    for (let l = 0; l < 360; l += 2) { const e = galToEq(l, 0); pts.push({ l, ...altAz(e.ra, e.dec, t, lat, lon) }); }
    const top = pts.reduce((a, b) => (b.alt > a.alt ? b : a));
    const ends = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      if ((a.alt >= 0) !== (b.alt >= 0)) {
        const f = a.alt / (a.alt - b.alt);
        let dz = ((b.az - a.az + 540) % 360) - 180;
        ends.push((a.az + dz * f + 360) % 360);
      }
    }
    return { center, top, ends };
  }

  const api = {
    milkyWay, galToEq, altAz,
    score, flags, cutReasons, runs, dewPointMagnus, WEIGHTS, CUT, NG_CAP,
    setLightPollutionProvider(fn) { lightPollutionProvider = fn || (() => null); },
    _items: { scoreMoon, scoreCloud, scoreDark, scoreClarity, scoreWind, scoreDew, scoreLight },
  };
  root.StarScore = api;
})(typeof window !== "undefined" ? window : this);

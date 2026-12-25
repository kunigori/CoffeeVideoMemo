# ロースターの出典と集計方法

ブランドは roasters.json の ID 単位で数える。国内の都道府県は roaster_locations.json の代表拠点（isPrimary）から集計する。支店を含めて地図や店舗を検索するときは各拠点の地域を使う。代表拠点はアプリ上の初期選択を表し、登記上の本社とは限らない。

## 2026-12-25 全国・海外追加調査（2026.12.25.2）

- [SHRUB COFFEE](https://shrubcoffee.com/shop/) は全焙煎を担う桑名店を代表とし、名古屋の NAGOYA と FUSHIMI を同じブランドに紐づけた。
- [specialtycoffee.info](https://specialtycoffee.info/map) の自家焙煎・ロースタリー情報を各店舗の詳細ページと突き合わせた。地図掲載点は概算。元のページは各拠点の sourceUrls に記録した。掲載分類に基づく選定で、各店の自社焙煎設備を全件独立に確認したものではない。
- 国内は [コーヒーまめさく](https://coffeegift.jp/)、店舗・観光案内を補足に利用した。[Geolonia 住所データ](https://geolonia.github.io/japanese-addresses/) で住所と座標のずれを点検し、国土地理院の住所検索結果も参照した。番地まで確認できない5件は locality とした。個別の出典は location.sourceUrl に記録した。
- 米国の一部は [Coffee Scholars](https://coffeescholars.com/coffee-map/united-states/) の[配布データ](https://coffeescholars.com/wp-content/themes/coffeescholars/assets/data/roasters.json)と店舗サイトで名称・焙煎関連の記載・住所の一部を照合した。配布データの原典は Foursquare Open Source Places、データ日付は 2025-02-06、表記ライセンスは [Apache 2.0](./Apache-2.0.txt)。名称・所在地・座標・Webサイトを抽出し、住所の整形、重複排除とアプリ用ID・精度区分の付与を行った。
- 追加国の代表座標は [Google Public Data countries.csv](https://developers.google.com/public-data/docs/canonical/countries_csv) を参照した。店舗位置には使っていない。
- 今回追加分は店舗ピンの現地確認を行っていない。営業状況未確認は unknown とし、調査日と原典の収録日は区別する。名簿の商用再配布条件は未確認。

## 既存の出典

以前の拠点には OpenStreetMap、公式店舗案内やリンク先の地図、TYPICA の店舗案内、コーヒーまめさくを使用している。座標出典は location.sourceUrl を参照する。sourceUrls には住所・店舗情報や以前の座標に関する補足出典も含む。

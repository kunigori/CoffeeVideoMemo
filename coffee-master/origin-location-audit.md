# 既存農園の位置情報調査（2026-12-24）

対象は更新前の `farm` 15件と `estate` 9件。座標・出典・確認日は [origins.json](./origins.json) の各レコードに記録した。`location.sourceUrl` は採用点の出典、`sourceUrls` には照合資料も含む。今回の12地点はすべて `approximate` で、畑の境界・収穫区画や測量精度は未確認。既存記録の位置は書き換えていない。

## 採用地点の意味

| 農園 | 照合内容と留意点 |
|---|---|
| El Diviso | Keen Coffee の度分秒を変換。Néstor Lasso 家の農園所在地を Cuppers Choice と照合し、Acevedo から Pitalito に訂正。Normandía 集落に近い概算点。 |
| La Palma y El Tucán | Zipacón の観光案内にある農園訪問地点。 |
| Hacienda La Esmeralda | Palmira の公開農園ピン。公式サイトで同農園の Palmira 区画を確認。Jaramillo など他区画の位置は表さない。 |
| Hartmann | Santa Clara の同名加工施設を代表点とした。所在地はパナマの事業者情報と照合。 |
| El Injerto | 公開地図の El Injerto A。El Paraíso の所在地コードと近接し、大学資料にも同名の精製施設がある。地図の行政区表示は Cuilco、資料は La Libertad で差があるため行政区は変更しない。 |
| Daterra | Patrocínio の農園案内地点。州の許認可資料で Daterra の Boa Vista 農園と所在地を照合。 |
| Inmaculada | Pichindé の事業所ピン。名称と電話番号末尾を別の事業者名簿と照合。複数区画の中心位置は未確認。 |
| Janson | 農園内の Coffee House。農園公式の見学案内で敷地内であることを確認。 |
| Kotowa | Kotowa Estate Coffee の公開ピン。公式サイトの Tradicional 農園のある Palo Alto 周辺と整合。個別区画は特定せず。 |
| La Minita | San José 州 Rosario の農園の短縮 Plus Code `QW53+5P6` を同地基準で復元し、セル中心を使用。 |
| Fazenda Ambiental Fortaleza | Mococa の同名農地の登録情報に掲載された中心点。 |
| Hacienda La Papaya | Saraguro の農園併設宿泊施設の訪問者が示す度分秒を変換。Loja 県の農園見学記事と生産者資料を照合。 |

地図データのうち Mapcarta 経由の Palmira、Hartmann、Janson は [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)、El Injerto A は [GeoNames](https://www.geonames.org/) 由来。アプリ配布時の各出典の利用条件と表示要件は別途確認が必要。

## 保留した地点

| 農園 | 次の確認事項 |
|---|---|
| El Paraíso | Cauca で Diego Bermúdez 氏の農園と確認できるピン。同名の他県の地点を除外。 |
| Deborah | Volcán の町の代表点と区別できる生産者の公開地点。 |
| Soledad（エクアドル） | Pepe Jijón 氏の Intag Valley の所在地と整合する経度。 |
| El Puente | Chinacla の Caballero・Herrera 家の農園と確認できる地点。同名地名を除外。 |
| Las Flores | Acevedo の Vergara 家の農園ピン。同名の他県の地点を除外。 |
| Monteblanco | Rodrigo Sánchez 氏の農園と確認できる地点。 |
| Potosí | Caicedonia の農園ピン。事業者の所在地だけでは農園を特定できない。 |
| Cerro Azul | Trujillo の農園ピン。同名の集落を除外。 |
| Sophia | Nueva Suiza の農園を特定できる座標。 |
| Nuguo | Jurutungo の Gallardo 家の農園ピン。地域の代表点を除外。 |
| La Soledad（グアテマラ） | [Alliance for Coffee Excellence](https://allianceforcoffeeexcellence.org/farm-directory/89-97-3/) の度分秒表記で秒が 932 と 362。小数点位置や分の小数表記かを別資料で確認するまで保留。 |
| Kilimanjaro | El Salvador の Aida Batlle 氏の農園ピン。ニカラグアの同名農園を除外。 |

## Cup of Excellence 公開名簿からの追加調査（2026-12-24）

[Farm Directory](https://farmdirectory.cupofexcellence.org/) の掲載情報を使用した。コロンビアとエクアドルは [コロンビア大会結果](https://cupofexcellence.org/colombia-2021/)・[エクアドル大会結果](https://cupofexcellence.org/ecuador-2021/) の農園リンクから地域を照合した。各農園の参照先は `sourceUrls` に記録した。品評会の出品単位と農園単位を区別し、商品は追加していない。

- 2021・2024・2025・2026年の掲載分から367農園を追加。国別に農園名のアクセント、接頭辞、空白などの表記差を照合し、複数年・部門の重複候補は原則として新しい掲載を優先した。同じ国内の同名別農園を取りこぼす可能性がある。
- 名称が生産者の名だけの例、所在地が国単位の例、国と住所に矛盾がある例などは見送った。標高は数値または範囲として読めるもののみ採用した。
- 同じ住所・座標が複数の農園で使われていた。今回の農園の `location` はすべて `unknown` とし、`parentOriginId` で地域に紐づけた。135件は市町村などの代表点、232件は広域の代表点を参照する。座標の出典は親地域の `location.sourceUrl` に記録した。農園の訪問先や圃場の位置には使用できない。
- この調査は公開情報の確認まで。商用配布時の名簿の再利用条件は未確認。

## アフリカ・アジアの追加調査（2026-12-25）

農園・エステート52件と親地域16件を追加。各地点の資料は `sourceUrls`、採用した座標の出典は `location.sourceUrl` に記録した。

| 国 | 農園の追加 | 農園・施設の概算点 | 地域を参照 |
|---|---:|---:|---:|
| ケニア | 18 | 12 | 6 |
| エチオピア | 10 | 5 | 5 |
| ルワンダ | 1 | 0 | 1 |
| タンザニア | 1 | 1 | 0 |
| インドネシア | 17 | 0 | 17 |
| インド | 4 | 3 | 1 |
| 日本 | 1 | 1 | 0 |

- [Belco](https://www.belco.fr/en/fermes/cafe/alaka) の農園別ページでは農園欄の座標と掲載産地を照合した。Makena、Francis Gakuru、Ruronzi、Ratnagiri、Botto、Chalchissa、Gundira Shela は所在地との整合に疑問が残り、親地域を参照する。精製所や生産者名しか確認できない出品は除外した。
- Fairview は見学受付、又吉は宿泊施設を含む農園の案内地点、Burka は農園の地図上の代表点。概算点は収穫区画や訪問経路を示さない。
- [インドネシア大会](https://cupofexcellence.org/indonesia-2021/) の農園欄と生産者欄を照合した。地区名と同じ名称を含むため、掲載名で検索できるようにし、座標は産地を参照する。既存の Bukit Sama と、同名で生産者の異なる複数出品は見送った。
- 台湾の既存5件の参照先を県から集落・郷へ変更。鄒築園は楽野村、卓武山は茶山村、他扶芽は特富野、嵩岳は古坑郷、92向陽は国姓郷を参照。エチオピアの Shantawene は Sidama と村の間に Bensa 地区を追加した。既存の農園IDと保存済みセッションは維持した。
- Mapcarta 経由の地点は [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) と [GeoNames](https://www.geonames.org/) に由来する。名簿・地図の商用配布条件と出典表示は配布前に確認が必要。

## 精製所と生産者組合（2026-12-25、データ版 2026.12.25.4）

精製所268件、組合・連合会59件、座標を参照するための親地域4件を追加。精製所はケニアの湿式精製所（Factory）を含めて `washing_station`、組合は `cooperative` とした。既存の `mill` と `factory` は変更していない。

| 国 | 精製所 | 組合・連合会 | 座標の扱い |
|---|---:|---:|---|
| ケニア | 196 | 43 | Nyeri、Kirinyaga、Embu の県代表点 |
| ルワンダ | 65 | 5 | 精製所は公開調査地点、組合は地域代表点 |
| エチオピア | 3 | 6 | 産地・町の代表点 |
| ブルンジ | 4 | 0 | Kayanza の代表点 |
| インドネシア | 0 | 5 | 県・産地の代表点 |

- [Kenya Coffee Year Book 2022/23](https://www.kenyacoffee.co.ke/resources/2023/Coffee%20Book%20Year%202023-24-compressed.pdf) の County、Society、Factory を照合した。FCS は Farmers Cooperative Society と展開し、略称は別名に収録した。精製所の `producers` に所属組合を記載。県と組合が異なる Kagumo、Mutitu、Thunguri は別ID。既存の精製所8件の出典や所属も補った。綴りや施設の区別が不確かな一部の行は保留した。
- [ルワンダ公的地図の精製所レイヤー](https://geodata.rw/server/rest/services/basemap/Coffee_Washing_Stations/FeatureServer/0)（NAEB、MINICOM、RLA）のうち調査時稼働かつ施設名が判別できる地点から選定。地物の座標を WGS84 で取得し、小数6桁で `approximate` として記録した。既存の Mahembe も同じ地区の調査点に更新。調査は2006〜2011年で、`verifiedAt` は資料確認日。稼働継続や現在の所有関係は保証できない。組合は [RWASHOSCCO](https://www.rwashoscco.com/our-farmers/) や各組合の公開情報も参照した。
- エチオピア・ブルンジでは輸入業者の精製所情報と組合資料を使用。インドネシアでは [Ketiara](https://ketiara.com/) や [Kokowagayo](https://kokowagayo.id/) などの資料を使用した。個別の参照先は各レコードの `sourceUrls` に記録した。組合に所属施設の座標は転記していない。
- 出典の商用再配布条件は配布前に確認が必要。精製所・組合は既存の産地選択欄で1件を選択する。既存セッションの保存内容は更新しない。

## 精製所・組合の追加調査（2026-12-25、データ版 2026.12.25.5）

既存936件を維持し、精製所179件、マイクロミル44件、協同組合・連合会127件を追加した。座標参照用の親地域18件は目標件数に含めていない。農園・商品・店舗の追加はない。

| 国 | 精製所 | マイクロミル | 組合 | 合計 | 施設の概算点 | 地域代表点 |
|---|---:|---:|---:|---:|---:|---:|
| エチオピア | 83 | 0 | 17 | 100 | 1 | 99 |
| ブルンジ | 50 | 0 | 0 | 50 | 0 | 50 |
| ルワンダ | 44 | 0 | 6 | 50 | 44 | 6 |
| インドネシア | 2 | 0 | 48 | 50 | 0 | 50 |
| コスタリカ | 0 | 44 | 1 | 45 | 0 | 45 |
| ペルー | 0 | 0 | 31 | 31 | 0 | 31 |
| コロンビア | 0 | 0 | 14 | 14 | 0 | 14 |
| ホンジュラス | 0 | 0 | 10 | 10 | 0 | 10 |
| 合計 | 179 | 44 | 127 | 350 | 45 | 305 |

- エチオピアは [Daye Bensa](https://www.dayebensacoffee.com/stations/bensa/index.html)、[Sucafina](https://sucafina.com/na/offerings/yirgacheffe-koke-washed-g1)、[Trabocca](https://www.trabocca.com/our-coffees/ethiopia/limu/nano-challa-cooperative/) などの施設・組合名を照合した。農園と同名の精製所は施設として個別の記載がある場合に採用。Bombe は [Mapcarta 掲載地点](https://mapcarta.com/W914871055)（[OpenStreetMap contributors](https://www.openstreetmap.org/copyright)）を使用。
- ブルンジは [Coffee Value Chain Study 付録2、PDF 57ページ](https://library.sweetmarias.com/wp-content/uploads/2020/08/Burundi-2008-Coffee-Value-Chain-Study-1.pdf#page=57) の Kayanza、Ngozi 区分を使用。2008年の資料で、現在の行政区分や稼働状況を保証しない。Buhoro はルワンダにも同名施設があり、国別に別IDとした。
- ルワンダは [NAEB、MINICOM、RLA の精製所地図](https://geodata.rw/server/rest/services/basemap/Coffee_Washing_Stations/FeatureServer/0) の調査時稼働地点から未登録の44件を追加。地物番号は各出典URL末尾、調査年は各説明欄に記録。現在の名称・稼働状況は未確認。
- インドネシアは [Rikolto](https://assets.rikolto.org/paragraph/attachments/cocoa_coffee_partners_profile.pdf)、[Progreso](https://www.progreso.nl/wp-content/uploads/2022/09/ENG-Progreso_Coop-profile-MPIG-AFB_2022.pdf)、各地の協同組合資料などを参照。連合会とそれぞれの加盟組合は個別に選択できる。
- コスタリカは Exclusive Coffees の [Tarrazú](https://www.exclusivecoffeecr.com/relationships_tarrazu.html)、[West Valley](https://www.exclusivecoffeecr.com/relationships_westValley.html)、[Central Valley](https://www.exclusivecoffeecr.com/relationships_centralValley.html) を参照。既存の Helsar de Zarcero とその参加農園は追加対象から除外。Central Valley の5施設は掲載小地域からカントンを照合した。
- 複数国の [Fairtrade Finder](https://www.fairtrade.net/en/fairtrade-finder.html) 掲載組合はコーヒーの小規模生産者組織を対象とし、FLO番号をIDと説明欄に記録した。住所は地域の照合に使用し、個別住所や電話番号は収録していない。登録地域は栽培区画を表さない。認証継続は未確認。
- すべての追加施設・組合に出典を記録し、同一国内の同名重複と親地域の国コード、座標・座標出典を検査した。別名での重複や移転、閉鎖の可能性は残る。資料・地図の商用再配布条件は別途確認が必要。

## 施設ごとの位置と検索用の読み（2026-12-25、データ版 2026.12.25.6）

12件の地域代表点を施設の概算点に更新。全件 `approximate` とし、旧セッションに保存済みの座標や親地域IDは変更していない。測量精度、訪問用の入口、現在の稼働状況は未確認。

- ケニアの Nyeri にある11精製所は Kenya Climate Smart Agriculture Project の環境・社会影響調査に記されたGPS値を採用した。出典PDFは各 `location.sourceUrl` に記録。Gatuya-Ini、Ichamama、Kiaguthu、Kigwandi は度分秒、Kagumoini は度分から変換した。Karie、Kianjogu、Gathaithi、Kieni、Ruthagati、Kiamabara は十進度を使い、南緯に負号を付けた。
- [Kiaguthu 報告書](https://www.kcsap.go.ke/sites/default/files/2023-04/Kiaguthu%20C%20F%20SPR-16-8-2022.pdf) は本文中に Karie と同一の値があるため、表紙・所在地の記述が一致し、Othaya 付近にある南緯0度35分24.8秒、東経36度57分7.3秒を採用した。Kiamabara は資料内に Kiambabara、Kiamambara の別表記があり、報告書の地図の施設名と地域を照合した。
- コスタリカの Don Mayo は [Exclusive Coffees の施設情報](https://www.exclusivecoffeecr.com/relationships_tarrazu.html) と [Beneficio don Mayo の公開地図](https://mapcarta.com/W921719930) を照合した。地図は [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) 由来。Altos de Abejonal は同名店舗と精製施設の一致が不明なため保留した。
- [手入力用の検索別名](./origin_search_aliases.json) は産地IDをキーとする。カナは利用者が入力しそうな読みの候補で、現地の公式表記や発音を保証しない。類似名があってもIDは統合しない。OCR用の別名・自動確定の判定とは独立して管理する。

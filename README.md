# LQM 뷰어 — Solid 불변 상태 + 순수 리듀서 + WebGPU/WGSL(폴백 WebGL2) + 스케일 인덱스 부분 로딩

LocationQuest(서울 156타일 레이어 JSON)에서 3D 지오메트리를 빌드 타임에 구워 전용 메시 팩(`seoul.lqm`)으로 저장하고,
브라우저가 HTTP Range 요청으로 필요한 블록만 읽어 렌더링하는 로컬 뷰어입니다. 3D 라이브러리 의존성 없음(Three.js 제거).

## 실행

```sh
npm install                # solid-js(런타임, ~7KB) + playwright-core(검증용)
python make_lqm.py         # 원본 타일 JSON → seoul.lqm (약 100초; LQM_OUT=경로, LQM_ONLY=타일,타일 로 일부만)
node server.mjs            # http://127.0.0.1:43970/  (WebGPU 있으면 WGSL, 없으면 자동 WebGL2 폴백; PORT=, LQM_PACK=다른 팩)
```

`make_lqm.py`의 `SRC`는 LocationQuest 저장소의 `game-map/public/cities/seoul/tiles`를 가리킵니다.
필요 패키지: Python 3 + numpy + mapbox-earcut.

## 아키텍처 (함수형 상태 기계)

```
[입력/완료/시간] ──► reduce / advance (state.js, 순수) ──► 새 불변 WorldState ──► Solid memo/effect ──► HUD DOM
                              │
                              └─ commands ──► 셸(viewer.js) ──► Range 로더·GPU 백엔드
                                                    └── 완료/실패 이벤트(jobId) ──► reduce
```

- **`state.js` (순수, DOM/GPU/네트워크 없음)**
  - `WorldState`: `{ epoch, camera, layers, viewport, tiles, jobs, nextId, landmarks, selection }` — 전부 불변 값.
  - 타일 상태: `{ baseLoaded, parts, terrainId…, visuals: { [scale]: { recs, alpha, fade } }, activeScale, targetScale, scaleJobs, baseJob, failed }`.
  - `reduce(state, event) -> { state, commands }`:
    - `schedule` (페이지 관리식 상주 집합): **원하는 집합 = 실제 프러스텀 ∪ 바깥 마진 링(클립 공간 ×1.28)**, 최대 140타일. 마진 타일은 우선순위를 낮춰(1.5e6+) 화면 안 타일 뒤에 로드해 화면에 들어오기 전에 준비됨.
      화면 픽셀 크기 기반 스케일 결정(히스테리시스 ±15%), 스케일 전환 페이드, 최대 3개 동시 작업 큐잉(프리페치 포함).
    - **지연 언로드 + LRU 상한**: 원하는 집합에서 빠진 타일도 `lastUsed` 기준 2.5초(`GRACE_MS`) 동안 상주 유지(팬·회전 왕복 시 재로드 없음). 상주 타일이 160개(`MAX_RESIDENT`)를 넘을 때만 오래된 `lastUsed` 순으로 축출하고, 축출된 타일의 진행 중 작업도 함께 취소. 실제 GPU 자원 회수는 셸의 diff sweep.
    - `baseReady / scaleReady / jobFail`: **jobId가 현재 `state.jobs`에 있을 때만 반영** → 늦게 온 응답·언로드된 타일의 완료가 새 상태를 오염시키지 못함.
    - 카메라 액션(`camera.fly/home/zoomBy/north/toggle2d/zoomAt/dblzoom`), `layer.set`(타일·작업 초기화), `reset`(epoch 증가) 등.
  - `advance(state, now, dt, input) -> state`: fly 보간, 키보드/드래그 카메라, 페이드 알파(종료 시 이전 스케일 제거), near/far 클립.
- **`viewer.js` (명령형 셸)**
  - 이벤트 → `dispatch` → `reduce` → 상태 커밋 → **자원 diff sweep**(상태가 참조하지 않는 GPU 리소스 `destroy()`), 명령 실행.
  - 비동기 완료는 항상 이벤트로 환류하며, 자원 등록은 커밋 직전에만 수행해 sweep이 in-flight 자원을 건드리지 않음.
  - Solid `createSignal`(WorldState) + `createMemo`(HUD) + `createEffect`(DOM 텍스트/스타일) — 프레임 루프는 Solid 밖 rAF에서 `advance → render → (140ms) schedule`.
  - 조작: 좌드래그 이동, 우드래그 회전/기울기, 휠 커서 기준 확대, 더블클릭 fly-to, WASD/QE/RF, 나침반·2D/3D·홈·전체 화면·축척·좌표.
- **`textures.py` (원본 팔레트·벽 패턴 이식, 오프라인 베이크)**: 원본 `spatial.js`의 `hashId`/`buildingStyle`/`districtPalette`와 `facade-material.js`의 `wallPattern`을 포팅해 빌드 타임에 텍스처를 굽습니다.
  - 벽 표면 12종(원본 `districtPalette`: 벽돌 적/갈, 타일, 석재, 스타코×2, 유리 2종, 패널, 타워 3종) + 한옥 벽 1종. **창은 굽지 않는다**: 벽 텍스처는 줄눈·패턴·풍화 얼룩만 있는 표면이고(3칸×3층 반복), 창은 셰이더가 벽마다 배치한다.
  - 지붕 22종: `districtPalette.roof` 평지붕 12종, 단독주택 `flatColors` 4종, 기와 6종(`tileColors`).
  - 텍스처는 sRGB로 저장하고 GPU가 샘플 때 디코드한다. 밉체인과 마지막 1×1(원거리 상자 LOD 색)은 **선형 공간에서** 평균낸다.
- **`make_lqm.py` 건물 베이크**: 벽마다 창 배치에 필요한 값을 정점에 굽는다.
  - 창 계열(`facade_family`, 등록 용도·역할·층수·연도·상가 유무): 주택·빌라 / 아파트(발코니) / 업무·상업(띠창) / 커튼월 / 창고·공장 / 한옥 / 무창.
  - 1층 처리: 상가(유리 전면+간판 띠+일부 셔터) / 필로티(1995년 이후 4층 이상 공동주택) / 단독주택 현관문.
  - 칸 나누기: 벽 길이를 계열별 목표 칸 폭(주택 3.3m, 아파트 2.9m, 업무 3.6m, 커튼월 1.8m, 창고 4.5m, 한옥 2.4m)으로 정수 등분해 `u`=칸 수로 굽는다. 창이 모서리에서 잘리지 않고 칸 가운데에 온다. 1.6m 미만 벽은 무창.
  - 맞벽: 벽 바깥 0.9m에 이웃 건물이 있으면 이웃 지붕 높이까지 무창으로 나누고, 0.2m에도 있으면(완전히 붙은 벽) 그 부분은 아예 그리지 않는다(어차피 안 보이고 겹치면 z-fighting).
  - 평지붕은 벽을 0.6~1.0m 더 올려 파라펫을 만든다(정점 추가 없음, 지붕선은 kind 상위 바이트).
- **민감 구역 숲 마스크 (`sensitive_zones.json`, `make_lqm.py`)**: 국내 지도 관례대로 군사·보안 구역은 건물·가로시설 없이 숲으로 그립니다.
  - `sensitive_zones.json`의 WGS84 폴리곤(현재 OSM relation 6064633 `landuse=military` USAG Yongsan, ODbL)을 베이크 시 타일 로컬로 옮겨,
  - 안에 중심·정점이 걸리는 `structures.buildings`, `street.*`(주차장·도로면·횡단보도·방지턱·램프·정류장·신호), `mobility.roads/bikePaths`를 제외하고,
  - 같은 면을 16m 격자로 지형을 따라가는 어두운 숲 바닥(잔디 재질)으로 덮고, 12m 지터 격자로 수목 인스턴스를 심습니다. 국립중앙박물관·전쟁기념관 등 마스크 밖 공공 시설과 외곽 도로는 유지됩니다.
- **`make_lqm.py` 물·다리 베이크**:
  - 물은 지형에 덮어씌우지 않고 수면 아래 낮은 지면 높이에 **수평으로** 놓는다(바닥 고저차 2.5m 넘는 하천만 지형을 따름). 모든 물가에 2.6m 석축 띠를 둘러 물과 둔치가 색 경계가 아니라 모서리로 만난다.
  - 다리(`mobility.bridges`)는 더 이상 강 위에 칠한 아스팔트가 아니다. 기록된 `deckY`에 상판·거더(큰 다리 2.6m)·방호벽·난간·가로등을 세우고, 축(PCA)을 따라 일정 간격으로 교각(코핑+기둥, 수면에는 확대기초)을 세운다. 한 다리를 여러 외곽선이 겹쳐 기록한 경우 가장 큰 것만 쓴다. 차선은 원본 `roads.js markStretch` 규칙(중앙 황색 복선·백색 점선·외곽 실선). 고가도로(내부순환로)도 같은 방식.
  - 서강대교는 붉은 닐센 아치(경간 150m, 라이즈 27m, 교차 행어)를 강 전체에서 가장 긴 수면 구간 한가운데에 한 번만 계산해 세운다.
  - 지면 다각형은 타일 정사각형으로 잘라(Sutherland–Hodgman) 이웃 타일과 겹쳐 그리지 않는다.
- **`shading.js` (두 백엔드 공통 조명·파사드, WGSL/GLSL 한 쌍)**:
  - 조명은 원본 `lighting-profile.json` day 프로필: 해 `#fff0da`×9/π(고도 40°, 남남서), 반구광 `#9dc0f5`/`#a3977f`×1.1/π, 하늘 반사 0.5, 노출 1.05, ACES + 원본 `atmosphere.js` 커스텀 곡선(S커브·스플릿 톤·하이라이트 압축). 모두 선형 공간에서 계산하고 마지막에 한 번 인코드. 안개는 원본 대기색 `#a3bfdf` 지수 안개, 배경도 같은 색을 톤매핑한 값.
  - 파사드: 칸·층 좌표로 창을 그린다. 같은 칸은 위아래로 같은 창 종류(실제 건물처럼 세로로 정렬), 창마다 커튼·블라인드·빈 방이 다르고, 유리는 하늘·거리 반사(프레넬)+햇빛 반짝임, 창틀·창턱·층 슬래브 띠·지면 접촉 음영, 파라펫 코핑.
  - 물(`waterRad`): 방향이 다른 7개 파열을 도메인 왜곡으로 휘어 반복 무늬가 없고, 픽셀보다 작아진 파열은 지우고 그 기울기 분산을 햇빛 반짝임의 거칠기로 넘긴다. 느리게 흐르는 바람장이 잔잔한 곳과 거친 곳을 만든다. 프레넬로 가까이는 녹회색 물빛, 멀리는 하늘, 수평선 바로 위에는 건너편 둑이 어둡게 비친다.
  - 칸이 화면에서 몇 픽셀 이하가 되면 계열별 평균 유리 비율로 섞은 평균색으로 사라진다. 상자 LOD 색도 같은 표(`FAM_COVER`, `GLASS_ALB`)로 구워서 **확대/축소 시 건물 색이 바뀌지 않는다**.
- **`props.js` (가로수·가로 시설물)**: 모든 소품 메시를 한 정점 배열(위치·법선·색 9 float)에 담고 종류마다 인스턴싱으로 그린다.
  - 나무 4형태(둥근 활엽·은행형 원추 타원·소나무·침엽 원뿔), 근경(약 130삼각형)·원경(약 26삼각형) 두 단계. 수종 40여 종을 형태·색·높이로 매핑(`make_lqm.py TREE_SPECIES`), 개체마다 높이 ±18%·회전·색조 변주. 수관은 랩 조명·아래쪽 어두움·잎 뭉치 노이즈.
  - 시설 8종: 가로등(도로 쪽 팔), 버스정류장(지붕·유리·광고판·노선판, 중앙차로 정류장 포함), 신호등(도로 위로 뻗은 팔 + 가로형 3구, 개체마다 적·황·녹 중 하나 점등), 교통표지판(색 4종), 소화전, 지하철 입구, 벤치, 배전함. 원천 `street.signals`는 대부분 표지판·소화전 등이라 `role`로 나눈다. 방향은 `toRoad`.
  - 컬링: 베이크가 종류 → 타일 안 240m 셀 순으로 정렬하고, 뷰어는 (종류, 셀) 단위로 거리 한계·시야 절두체를 검사해 그리기를 건너뛴다. 셰이더는 인스턴스별로 거리 페이드(디더)와 나무 상세 단계 전환(300m)을 한다. 거리 한계: 나무 1.8km, 가로등 600m, 신호등 500m, 정류장 400m, 표지판 260m, 소화전·벤치 150m.
- **`backend.js`**: `pickBackend(stage, atlas)` → WebGPU/WGSL(어댑터 있으면) 또는 WebGL2/GLSL ES 3.00(자동 폴백). 같은 자원 빌더 API(`makeUbo/buildTerrain/buildColored/buildBuilding/buildTrees/buildPoints/render`).
  - **지평선 배경(구면 메시 아님)**: 전체 화면 삼각형 하나를 깊이 쓰기 없이 먼저 그리고, 카메라 basis로 월드 시선 광선을 복원해 `az=atan2(x,z)`, `el=asin(y)`로 **지평선 대(帯) 파노라마**(2048×128, el −6.9°..+17.2°)를 샘플. 원천 표고 타일 전체(12m 격자)에서 중심 시점 기준 방위별 최고 고도각을 레이캐스팅해 능선 실루엣·거리별 대기 원근·먼 시가지 안개 띠·지면 안개를 선형 광으로 베이크했고, 밴드 밖은 같은 하늘/지면 그라디언트로 이어지며 태양 글로우·톤맵은 다른 셰이더와 동일(`toneMap`). 마지막 타일 뒤가 허공이 아니라 서울 분지의 산 능선과 안개로 이어짐.
  `texture_2d_array`/`sampler2DArray` 2개(벽 13층 512px, 지붕 22층 256px, sRGB 포맷)를 밉맵+repeat+선형 필터로 샘플. 면 법선은 카메라 기준 상대 좌표의 미분으로 구한다(월드 좌표 x≈-11700m에서는 f32가 1mm 단위라 근접 시 법선이 픽셀마다 튀었다).
  겹치는 원천 외곽선 때문에 몇 mm 차이로 겹친 벽은 건물마다 `seed & 7` × 1.2cm만큼 카메라 쪽으로 당겨 한쪽이 항상 이기게 한다.
- **`pack.js`**: LQM 팩 Range 로더, 파트 파서, CPU 디코더, 아틀라스 로더(팩 끝의 gzip 아틀라스 Range 요청·해제·밉체인 파싱).
  - 블록은 파일에 **빈틈없이 연속 저장**되고 블록 i 파일 오프셋은 블록 테이블 `storedLen`의 누적합(`dataStart + Σ_{j<i} storedLen_j`)입니다. 예전 64KB 고정 슬롯 패딩(파일 284MB 중 실제 101MB)이 사라졌습니다.
  - **Range 요청 배치**: 미캐시 블록의 연속 구간을 하나의 Range 요청으로 묶고(`loadBlocks`), 한 파트의 모든 블록(`fetchPartBytes`)·한 타일의 여러 파트(`fetchParts`)를 연속 구간별 1요청으로 받습니다. 베이크는 타일 payload 앞머리에 base 파트(지형·지면·수목·시설점)를 연속 블록 런으로 배치하고 디렉터리에 `baseBlocks`를 기록하므로, base 작업은 **타일당 Range 요청 1회**로 파트 테이블+base 전체를 받고, 스케일 작업은 건물 파트당 1회로 끝납니다. 디코드한 블록 캐시는 1200블록 LRU(약 75MB 상한)로 제한합니다.
- **`math.js`**: 벡터·투영/뷰 행렬.

## 팩 포맷 (`LQM1`)

- 페이지 4096B, 블록 원본 65536B 단위 gzip(codec 1) 또는 raw(codec 0)을 **연속 저장**(파일 오프셋 = `dataStart + Σ_{j<i} storedLen_j`; 고정 슬롯/패딩 없음).
- 헤더 페이지 → 타일 디렉터리(32B/엔트리: level, tx, tz, partCount, flags, firstBlock, blockCount, payloadBytes, `baseBlocks`(base 파트가 차지하는 앞쪽 연속 블록 수)) → 블록 테이블(12B: rawLen, storedLen, codec) → 데이터 블록(연속) → 아틀라스. 헤더 offset 64: `atlasOff(Q), atlasStored(Q), atlasRaw(Q), codec(B)` — 데이터 블록 끝 4096 정렬 위치에 gzip 아틀라스(벽 13×512px + 지붕 22×256px RGBA8 sRGB 밉체인 + 지평선 대 2048×128 RGBA8 sRGB 12밉, raw 27.26MB → 저장 3.47MB).
- 타일 payload: 헤드 32B + 파트 테이블 20B×N(`kind, pal, scale, count, indexCount, byteOffset, byteLength`) + 파트 데이터.
  - `0` 표고 격자: `u32 cols, u32 rows, u16 dm[cols*rows]`
  - `1` 건물: 인터리브 16B/정점 = `unorm16x4` 위치(8B) + `unorm16x4` facade(8B) + `u16` 인덱스.
    - facade.xy: 벽 = (칸 수 + 16, 층 수 + 8) × 100 (셰이더 `×655.35`), 지붕 = (미터 + 640) / 0.05 (셰이더 `×3276.75`; 640m 오프셋은 타일 로컬 음수 좌표가 0으로 잘리지 않게 하고 지붕 텍스처 주기 8m·4m의 배수), 상자 = 선형 RGB.
    - facade.z: `matId | seed<<6`. facade.w(kind word): bit 0-1 kind(0 벽, 1 지붕, 2 상자), bit 2-4 창 계열, bit 5-6 1층 처리, bit 8-15 지붕선(층 수, 파라펫이 있을 때).
    - `pal 0` = 근접 메시(scale 0): 벽 재질은 원본 `buildingStyle()` 그대로, `roof=pitched`는 박공지붕(박공벽은 무창), `roof=hanok`은 한옥 벽+기와 우진각지붕, 평지붕은 캡+파라펫. `pal 1` = 상자(scale 1~3, 면적·높이로 솎아냄, 벽면=벽 평균색과 유리를 계열별 비율로 섞고 건물별 색조를 곱한 색, 윗면=지붕 평균색). 64KB 블록 경계 정렬. 팩 크기 105.41MB(아틀라스 포함, 블록 연속 저장으로 슬롯 패딩 제거) / 105.35MB stored(4,279블록; 아틀라스 3.47MB 포함).
  - `2` 수목 인스턴스(8B: x·z·y u16, 형태×16+색조, 높이 dm), `3` 시설점 인스턴스(8B: x·z·y u16, 종류, 방위 256분할) — 둘 다 종류 → 240m 셀 순 정렬
  - `4` 랜드마크 컬러 메시(위치 unorm16x4 + rgba unorm8x4 + 인덱스) — 남산서울타워(타일 `-12_0`, dir flags bit0)
  - `5` 지면 컬러 메시(같은 레이아웃, alpha=재질ID: 1 잔디·2 물·3 아스팔트·4 포장·5 페인트·6 콘크리트·7 도장 강재) — 다리·석축 포함
- 좌표: 타일 로컬 x,z를 ±(타일반폭+160m) 범위 u16, y는 0~1024m u16.

## 검증

- `node verify-state.mjs` — 순수 상태 기계 11개 테스트(중복/늦은 완료 무시, 실패 기록, 레이어 토글, fly 보간, 유예 후 지연 언로드 등, 브라우저 불필요)
- `node verify-scale.mjs` — 헤드리스 Chrome: 부팅→중거리→원거리→복귀 스트리밍(타일/스케일/바이트/랜드마크 유지; 마진 프리페치로 boot 34→43타일, far 59→78타일) + 지평선 배경
- `FORCE_WEBGL=1 node verify-scale.mjs` — WebGL2 폴백 경로 동일 검증
- `node verify-ui.mjs` — 버튼·드래그·휠·더블클릭·키보드·나침반·홈·좌표

## 알려진 한계

- 원경 전체 도시(약 59타일, 약 1.8M tris)는 데스크톱 기준이며 모바일 60fps 예산에는 아직 무겁다(먼 거리 백드롭/병합 필요).
- 그림자맵·환경맵·후처리 패스는 없다(성능 우선). 해·하늘·반사는 셰이더 안 상수로 근사하고, 시간대는 day 하나다.
- 창 배치는 등록 용도와 해시로 정한 규칙이고 실제 건물의 창 위치는 아니다. 법선맵·실외기·방범창 같은 입체 부속과 야간 발광은 없다.
- 원천 타일이 한강 남쪽 서부(여의도~노량진, x ≤ -12, z ≥ 4)를 포함하지 않아 그 구간은 강과 남안이 비어 보인다.
- 다리는 서강대교 아치 외에는 일반형(거더교)이다. 성수대교 트러스, 동호대교, 반포대교 분수·잠수교 같은 개별 형태는 없다.
- 원본은 `roof=hanok` 건물을 별도 한옥 전용 모델로 대체하지만, 여기서는 지붕만 기와 우진각으로 근사하고 벽은 한옥 텍스처를 사용.

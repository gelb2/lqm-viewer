# LQM 뷰어 — Solid 불변 상태 + 순수 리듀서 + WebGPU/WGSL(폴백 WebGL2) + 스케일 인덱스 부분 로딩

LocationQuest(서울 156타일 레이어 JSON)에서 3D 지오메트리를 빌드 타임에 구워 전용 메시 팩(`seoul.lqm`)으로 저장하고,
브라우저가 HTTP Range 요청으로 필요한 블록만 읽어 렌더링하는 로컬 뷰어입니다. 3D 라이브러리 의존성 없음(Three.js 제거).

## 실행

외곽 건물은 `python make_basemap.py`로 지형과 함께 생성합니다. `skyline.py`는 OSM 주거·상업·공업 구역과 아파트 단지에 건물군을 배치하고 구역의 높이·층수 태그가 없으면 용도별로 추정합니다. 개별 동 위치와 높이는 원경용 근사값입니다. `basemap.bin.gz`의 수면 인덱스 뒤에는 `SKY1`, 상세 영역 배경 인덱스 개수(u32), 건물당 16바이트의 위치·높이·크기·방향·색상 레코드가 들어갑니다. [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)

```sh
npm install                # solid-js(런타임, ~7KB) + playwright-core(검증용)
python make_lqm.py         # 원본 타일 JSON → seoul.lqm (병렬 빌드 및 캐시 자동 사용)
python make_basemap_data.py # 최초 1회(네트워크): terrarium DEM z11 + OSM 수계·토지피복 → .lqm-cache/basemap/
python make_basemap.py     # 캐시로 basemap.bin.gz 생성 (광역 지형·강·피복, 약 1분)
node server.mjs            # http://127.0.0.1:43970/  (WebGPU 있으면 WGSL, 없으면 자동 WebGL2 폴백; PORT=, LQM_PACK=다른 팩)
                           #   지도 파일은 R2 대신 이 폴더의 seoul.lqm 등을 쓴다(mapfiles.js를 로컬 주소로 바꿔 내준다). LQM_REMOTE=1이면 R2 그대로
```

`make_lqm.py`의 `SRC`는 LocationQuest 저장소의 `game-map/public/cities/seoul/tiles`를 가리킵니다.
필요 패키지: Python 3.11 이상 + numpy + mapbox-earcut + matplotlib.

기본 작업 프로세스 수는 논리 코어 수와 12 중 작은 값입니다. `LQM_WORKERS=1`로 순차 실행할 수 있습니다.
`LQM_ONLY`에 쉼표로 구분한 타일 이름을 지정할 때는 `LQM_OUT`에 별도 팩 경로를 지정하세요.
압축된 타일과 텍스처, 교량 정보는 `.lqm-cache/`에 저장됩니다. 입력 파일명·크기·수정 시각과 빌드 코드가 같으면 재사용합니다.
전체 재생성이 필요하면 빌드가 끝난 뒤 이 폴더를 삭제하고 다시 실행하세요.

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
    - `schedule` (페이지 관리식 상주 집합): **원하는 집합 = 실제 프러스텀 ∪ 바깥 마진 링(클립 공간 ×1.28)**, 최대 150타일, 시야 컬 거리 14km. 마진 타일은 우선순위를 낮춰(1.5e6+) 화면 안 타일 뒤에 로드해 화면에 들어오기 전에 준비됨.
      화면 픽셀 크기 기반 스케일 결정(히스테리시스 ±15%), 스케일 전환 페이드, 최대 6개 동시 작업 큐잉(프리페치 포함).
    - 광역 화면에서는 최대 22km까지 축소할 수 있습니다. 타일 중심이 카메라에서 5.4km 이상 떨어지면 상주 원경을 사용합니다. 2.65~5.4km에서는 화면에서 160px 이상인 타일의 건물만 추가로 읽습니다. 2.65km 이내에서 지형과 상세 도로를 읽고, 타일 경계까지의 거리에 따라 수목과 시설물을 따로 요청합니다.
    - **지연 언로드 + LRU 상한**: 원하는 집합에서 빠진 타일도 `lastUsed` 기준 2.5초(`GRACE_MS`) 동안 상주 유지(팬·회전 왕복 시 재로드 없음). 상주 타일이 190개(`MAX_RESIDENT`)를 넘을 때만 오래된 `lastUsed` 순으로 축출하고, 축출된 타일의 진행 중 작업도 함께 취소. 실제 GPU 자원 회수는 셸의 diff sweep.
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
- **광역 베이스맵 (`make_basemap_data.py` + `make_basemap.py` → `basemap.bin.gz`)**: 156개 조사 타일은 960m 타일 블록 중 **불규칙한 계단 모양**만 덮어서 도시·지형·한강이 계단 경계에서 뚝 잘리고 바깥은 합성 능선뿐이었습니다. 이제 도시 주변 **66×70km 실제 데이터 사각형**(x −48..18km, z −30..40km: 인천~하남, 의정부~수원)을 외부 오픈 데이터로 채웁니다.
  - **표고**: AWS/Mapzen terrarium DEM 타일 z11(≈60m/px, 25장)을 조사 표고와의 편차(수목·건물 바이어스 ≈ +4~7m)를 1km 격자 중앙값 장으로 보정해 쓰고, 조사 타일이 있는 곳은 12m 원천 DEM(240m 격자로 샘플), 없는 타일·바깥은 보정한 terrarium을 씁니다. 계단 경계는 가우시안 가중치(≈1km)로 교차 혼합해 높이 단차가 없습니다. 데이터 사각형 너머는 경계 고도에서 방위별 원경 산맥 프로파일로 이어지는 넓어지는 스커트(×1.55, 중심 60km)로 지평선을 닫습니다.
  - **수계**: OSM Overpass에서 `natural=water`/`waterway=riverbank`/`reservoir` 폴리곤(관계 multipolygon은 outer/inner way를 끝점으로 이어 붙여 링 복원, 섬 구멍 유지)을 받아 8m 단순화 후 타일과 같은 수위 규칙(원천 DEM+보정 terrarium 결합 높이장)으로 메시화합니다. 조사 타일 안 수면과 겹치는 OSM 수면은 먼저 그려 타일 자체 수면이 덮게 하고, 조사 영역 밖(한강 하류·팔당호·탄천·안양천 등)은 OSM 수면이 이어 그립니다.
  - **토지피복**: OSM `landuse`/`natural`/`leisure`(주거·상업·공업, 숲, 논밭·공원·초지 등 5.9만 폴리곤)를 64m 래스터로 굽고 각 정점에 `(forest, urban, green)` 가중치(unorm8×4, 28B 정점)로 심어, 베이스맵 셰이더(`WGSL_BASEMAP`/`GL_BT_*`)가 절차적 패치워크 대신 **실제 숲·도시·들판**을 칠합니다. 타일 가장자리와 바깥 마을·산이 같은 재질로 이어집니다.
  - 평면이 아니라 실제 메시이므로 카메라를 이동·회전·기울이거나 멀리 축소해도 산·강·도시 외곽의 위치·시차·안개가 맞습니다. **깊이 테스트·쓰기 없이 배경 다음, 상세 타일보다 먼저** 그리는 색-only 언더레이(`pBasemap`, 수면 `pBasemapWater`)라서 로드된 타일의 지형·지면·물·건물이 항상 위를 덮고(코스 지형과의 미세 높이차로 인한 z-fight 없음), 로드 안 된/시야 밖 타일 자리는 하늘색 대신 실제 지형·숲·강·안개가 채웁니다.
  - 포맷 LQB3: `'LQB3'`, u32 정점/인덱스/수면 정점/수면 인덱스 수 + 지형 정점(28B: float32 xyz+normal, unorm8×4 cover) + u32 인덱스 + 수면 정점(float32 xyz) + u32 인덱스. 297×312=92,664정점·184,112삼각형 + 수면 1,623폴리곤(타일 279 + OSM)·83,740삼각형, raw 6.85MB → gzip **3.19MB**. 소스 캐시는 `.lqm-cache/basemap/`(git 무시, `make_basemap_data.py`가 다시 받음).
  - 하늘 배경 패스(`WGSL_BG`/`GL_BG_FS`)는 이제 **순수 하늘 그라디언트 + 수평선 안개 띠 + 태양 글로우**만 그립니다(베이크된 능선 파노라마는 더 이상 샘플하지 않음).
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
  - 하늘(`skyDome`·`clouds`·`airCol`): 고도에 따라 짙은 파랑에서 옅은 지평선으로, 해 주변은 따뜻한 산란광, 2.2 km 높이의 뭉게구름 층(fbm, 해 쪽 면은 밝고 아래는 회청색, 느리게 흐름). 안개는 보는 방향의 공기색(해 쪽이 더 밝고 따뜻함)으로 섞여 지평선의 하늘과 이어진다. 유리·물의 하늘 반사도 같은 하늘과 구름을 비춘다.
  - 시간대: 기본은 새벽(출근길 아침)이다. 원본 `lighting-profile.json`의 region dawn 프로필(햇빛 `#ffd19c`, 하늘 `#4f80bd`→`#dcd6cb`, 안개 `#b3c6d8`, 공기 `#8fa8cf`)을 따르고, 해는 동남동 14°에 둔다. 낮은 땅에 물안개 층(고도 35 m 아래가 가장 짙고 50 m마다 1/e로 옅어짐)을 깔아 강과 시가지는 뿌옇고 산과 고층은 그 위로 솟는다. 그림자가 없는 대신 하늘빛을 낮보다 키우고 안개가 흩뜨린 햇빛(6%)을 고르게 더해 해를 등진 면도 읽힌다. `?time=day`면 예전 낮이다(먼 나무 임포스터는 새벽 빛으로 구워져 있다).
  - 해 질 녘·밤: `?time=dusk`, `?time=night`(원본 region dusk·night 프로필). 밤에는 창의 절반쯤에 불이 켜지고(따뜻한 전등과 흰 LED 반반, 커튼 뒤는 흐리게) 상점은 거의 다 켜지며 간판이 빛난다. 멀리서 창이 한 픽셀보다 작아지면 켜진 창의 평균 빛으로 바뀐다. 랜드마크는 원본 재질 플래그(금속·광택·야간 발광·조명)를 그대로 써서, 낮에는 유리가 하늘을 비추고 금속은 제 색으로 하늘을 반사하며 칠과 석재에는 얼룩이 진다. 밤에는 유리창이 층·칸마다 따로 켜지고, 벽은 바닥에서 비추는 투광 조명을 받는다. 가로등 갓과 정류장 광고판, 도로 위 가로등 빛, 도시 불빛을 받은 구름도 있다.
  - 하루와 타임랩스: 지도 아래 바에서 시각을 고르고(슬라이더) ▶로 시간을 흘려보낸다(속도 1분·10분·1시간·4시간/초). 해는 10월 20일께 서울(북위 37.57°)의 실제 자리에 뜬다(6:52 동남동에서 떠서 12:16 남중(고도 41°), 17:41 서남서로 짐). 이 날짜는 아침 출근길(8:08) 해가 고도 14°·방위 117°, 곧 새벽 프로필을 그린 자리에 오도록 골랐다(4월 말이면 아침 해가 동북동이라 남쪽 벽이 역광이 되어 도시가 뿌옇게 보인다). 빛은 해의 높이로 이어 붙인다: 30° 위는 낮, 14°부터 -4°까지는 아침이면 새벽·저녁이면 해 질 녘 프로필, -12° 아래는 밤. 해 뜨기 전에는 안개가 옅다가 해가 비추며 짙어진다. 해는 지평선 1.5° 아래에서 빛이 다하고, 9° 아래부터는 달빛이 비춘다. 어두워지면 창이 하나씩 켜지고(자정 넘어 4분의 1까지 줄었다가 5시부터 다시 늘어남), 상점은 23시께, 랜드마크 투광 조명은 자정에 꺼지며, 가로등은 해 질 때부터 뜰 때까지 켜진다. `?t=HH:MM`으로 시각을 정해 열 수 있고, `?time=`은 그 시각(day 13:00, dusk 17:36, night 22:30, 기본 8:06)으로 연다. 조명 값 20개(vec4)는 셰이더 상수가 아니라 매 프레임 올리는 유니폼이다(`shading.js` `LIGHT_SLOTS`).
- **`post.js` (화면 후처리, 두 백엔드 공통)**: 장면을 half-float 타깃에 그리고(알파에 눈에서의 거리) 두 패스를 더한다. ① 반해상도 SSAO: 거리로 표면을 복원해 반구 12점을 검사, 벽과 땅·벽과 벽이 만나는 구석을 어둡게(350~1200 m에서 사라짐). ② 합성: 깊이 기준 3×3 블러로 AO 적용, 약한 언샤프 마스크, 해가 보일 때만 그 주변 글레어, 미드톤 채도 +7%·약한 S커브·따뜻한 하이라이트/차가운 그림자, 비네트. `?post=0`이면 끄고 예전처럼 캔버스에 바로 그린다. WebGL2는 `EXT_color_buffer_float`이 없으면 자동으로 끈다.
- **`props.js` (가로수·가로 시설물)**: 모든 소품 메시를 한 정점 배열(위치·법선·색 9 float)에 담고 종류마다 인스턴싱으로 그린다.
  - 나무 4형태(둥근 활엽·은행형 원추 타원·소나무·침엽 원뿔), 근경(약 130삼각형)·원경(약 26삼각형) 두 단계. 수종 40여 종을 형태·색·높이로 매핑(`make_lqm.py TREE_SPECIES`), 개체마다 높이 ±18%·회전·색조 변주. 수관은 랩 조명·아래쪽 어두움·잎 뭉치 노이즈.
  - 시설 8종: 가로등(도로 쪽 팔), 버스정류장(지붕·유리·광고판·노선판, 중앙차로 정류장 포함), 신호등(도로 위로 뻗은 팔 + 가로형 3구, 개체마다 적·황·녹 중 하나 점등), 교통표지판(색 4종), 소화전, 지하철 입구, 벤치, 배전함. 원천 `street.signals`는 대부분 표지판·소화전 등이라 `role`로 나눈다. 방향은 `toRoad`.
  - 컬링: 베이크가 종류 → 타일 안 240m 셀 순으로 정렬하고, 뷰어는 (종류, 셀) 단위로 거리 한계·시야 절두체를 검사해 그리기를 건너뛴다. 셰이더는 인스턴스별로 거리 페이드(디더)와 나무 상세 단계 전환(300m)을 한다. 거리 한계: 나무 1.8km, 가로등 600m, 신호등 500m, 정류장 400m, 표지판 260m, 소화전·벤치 150m.
- **`landmarks.js` (랜드마크)**: 원본 게임이 만드는 랜드마크 모델을 그대로 옮긴 `landmarks.lqb`를 연다. 디렉터리와 모든 덩어리의 원경 단계(약 6.3MB)만 처음에 받고, 덩어리마다 근경·중경 단계는 카메라가 중경 거리 안에 들어올 때 Range 요청으로 받아 GPU에 올린다(동시 3개, 가까운 것부터; 멀어지면 해제). `backend.js`의 `buildLandmarkSet`이 덩어리별로 거리에 맞는 단계를 시야 절두체 안에서만 그린다(매끈한 법선, 양면, 금속·유리 반사). 이 파일이 있으면 팩의 kind 4 타워 모델은 쓰지 않는다.
- **`backend.js`**: `pickBackend(stage, atlas)` → WebGPU/WGSL(어댑터 있으면) 또는 WebGL2/GLSL ES 3.00(자동 폴백). 같은 자원 빌더 API(`makeUbo/buildTerrain/buildColored/buildBuilding/buildTrees/buildPoints/render`).
  - **하늘 배경 패스**: 전체 화면 삼각형 하나를 깊이 쓰기 없이 먼저 그려 카메라 basis로 시선 광선을 복원하고, 지평선 위는 `SKY_HOR→SKY_ZEN` 그라디언트(수평선 근처는 안개색 `HAZE`로 블렌딩)+태양 글로우, 아래는 안개색으로 칠합니다. 지평선 실루엣은 배경 그림이 아니라 **광역 베이스맵 + 상세 타일의 실제 지형 메시**가 만들고, 안개(`finish`)가 먼 지형을 같은 `HAZE` 색으로 이어 줍니다.
  `texture_2d_array`/`sampler2DArray` 2개(벽 13층 512px, 지붕 22층 256px, sRGB 포맷)를 밉맵+repeat+선형 필터로 샘플. 면 법선은 카메라 기준 상대 좌표의 미분으로 구한다(월드 좌표 x≈-11700m에서는 f32가 1mm 단위라 근접 시 법선이 픽셀마다 튀었다).
  겹치는 원천 외곽선 때문에 몇 mm 차이로 겹친 벽은 건물마다 `seed & 7` × 1.2cm만큼 카메라 쪽으로 당겨 한쪽이 항상 이기게 한다.
- **`pack.js`**: LQM 팩 Range 로더, 파트 파서, CPU 디코더, 아틀라스 로더(팩 끝의 gzip 아틀라스 Range 요청·해제·밉체인 파싱).
  - 블록은 파일에 **빈틈없이 연속 저장**되고 블록 i 파일 오프셋은 블록 테이블 `storedLen`의 누적합(`dataStart + Σ_{j<i} storedLen_j`)입니다. 예전 64KB 고정 슬롯 패딩(파일 284MB 중 실제 101MB)이 사라졌습니다.
  - 헤더 96·104바이트 위치의 uint64 두 값은 아틀라스 뒤에 붙는 광역 gzip 데이터의 시작 위치와 길이입니다. 한 번의 Range 요청으로 각 타일의 파트 목록, 48m 격자 지형, 녹지, 주요 도로, 수면, 교량 상판과 S3 건물을 읽습니다. 이전 팩은 기존 타일별 로딩 경로로 열립니다. 수목과 시설물은 각각 별도 블록에서 시작하며, 연속된 미캐시 블록은 요청 하나로 묶습니다.
- **`math.js`**: 벡터·투영/뷰 행렬.

## 랜드마크 (`landmarks.lqb`, `tools/landmarks/`)

원본 LocationQuest의 서울 6개 구역(남산·종로·강남·동대문·홍대·삼성)에서 게임이 직접 만드는 랜드마크 메시를 뽑아 옮긴다: N서울타워와 광장·팔각정·봉수대·케이블카, 광화문·흥인지문(옹성)·숭례문 등 성문과 서울 성곽, DDP, 봉은사, 세종문화회관·세종대왕상·이순신장군상, 명동성당, 종로·강남·홍대·삼성의 이름 있는 건물(무역센터 등), 동상·조형물. 일반 한옥 주택은 팩의 팔작지붕 건물로 남긴다.

1. **추출** (`tools/landmarks/export.mjs`): 원본 게임에 `game.patch`를 적용해(랜드마크 조립 함수마다 `LQ:*` 그룹으로 분리, GPU 업로드 뒤 배열 유지, 불러온 타일 모두 근경 단계까지 생성) 띄우고, 헤드리스 Chrome으로 구역 상자를 훑으며 장면의 `LQ:*` 메시를 월드 좌표(X = e − 210240, Z = 551040 − n, 오프셋은 게임 자신의 `epsg5186`으로 보정, 오차 ±5cm)로 꺼낸다. 위치·법선·정점색(재질색 × 정점색 × 텍스처 표본)·마감(거칠기·금속·발광)을 담는다. 간판처럼 글자 그림인 재질은 뺀다.
2. **포장** (`tools/landmarks/pack.mjs`): 구역 실행끼리 겹친 같은 메시를 정점 표본으로 걸러 내고(10cm 이내 90%), 정점을 용접한 뒤 160m 셀 덩어리로 나눈다. meshoptimizer로 세 단계를 만든다: 근경(5cm 오차, 경계 고정), 중경·원경(전환 거리의 0.2%·0.12% 오차, 약 1~2픽셀; 작은 분리 조각 제거). 중경·원경에서는 수평에 가까운 면 바로 위에 그 단계 오차의 1.5배보다 가까이 다른 면이 덮여 있으면 뺀다(지붕 20cm 밑의 단청 처마 안쪽면, 천장): 둘 다 남기면 단순화가 한쪽을 다른 쪽 위로 밀어 올려 팔각정 지붕 위로 초록 단청이 비친다. 타워는 아래에서 올려다보므로 빼지 않는다. 원경 오차를 더 키우면 기둥이 지워져 지붕이 뜬다. 정점 16B(위치 snorm16 ×3, 법선 snorm8 ×3, sRGB 색 + 플래그), 인덱스 u16(65535 초과 덩어리는 u32).
3. **팩에서 빼기**: 랜드마크가 대신하는 건물 261동의 `sourceId`를 `landmarks_replaced.json`에 적고 `make_lqm.py`가 그 건물을 굽지 않는다(성문은 모델 바닥 안에 중심이 있는 한옥 건물로 찾는다).

파일: `'LQLM'` u32 2, u32 디렉터리 길이, u32 원경 길이 | JSON 디렉터리 | gzip(원경 단계 전부) | 덩어리마다 gzip(근경 정점 + 근경·중경 인덱스). 266 덩어리, 43.6MB(시작 시 6.4MB). 삼각형 합계 근경 3.54M · 중경 1.16M · 원경 0.54M. 거리 단계(덩어리 경계구까지): 타워 900/3500/30000m, 큰 건물 250/1400/4500m, 성곽 300/1200/3000m, 그 밖 250/800/2200m. 헤드리스 측정에서 랜드마크가 그리는 삼각형은 시점에 따라 8만~29만(광화문 16만, 종로 상공 29만, 강남 17만).

다시 만들기: 원본 저장소 `game-map`에 `git apply --ignore-whitespace tools/landmarks/game.patch`를 적용한 사본에서 `npx vite --port 43980`(설정은 `export default { appType: 'mpa' }`만 둔다), `tools/landmarks`에서 `npm install` 뒤 구역마다 `node export.mjs <구역> raw [여백m] [꼬리표]`(남산·종로·동대문은 여백 650m로 한 번 더), `node pack.mjs raw`, 그다음 `python make_lqm.py`.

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

- 광역 데이터는 시작할 때 한 번 내려받아 GPU에 유지합니다. 모바일 기기별 프레임 성능은 별도 측정이 필요합니다.
- 그림자맵·환경맵·후처리 패스는 없다(성능 우선). 해·하늘·반사는 셰이더 안 상수로 근사하고, 시간대는 day 하나다.
- 창 배치는 등록 용도와 해시로 정한 규칙이고 실제 건물의 창 위치는 아니다. 법선맵·실외기·방범창 같은 입체 부속과 야간 발광은 없다.
- 원천 타일이 한강 남쪽 서부(여의도~노량진, x ≤ -12, z ≥ 4)를 포함하지 않아 그 구간은 강과 남안이 비어 보인다.
- 다리는 서강대교 아치 외에는 일반형(거더교)이다. 성수대교 트러스, 동호대교, 반포대교 분수·잠수교 같은 개별 형태는 없다.
- 원본은 `roof=hanok` 건물을 별도 한옥 전용 모델로 대체하지만, 여기서는 지붕만 기와 우진각으로 근사하고 벽은 한옥 텍스처를 사용.

## Cloudflare Workers and R2

Use worker.mjs as the entry point. Bind MAPS to an R2 bucket containing seoul.lqm,
landmarks.lqb, basemap.bin.gz, tree_atlas.lqa and leaf_atlas.lqa at its root. Bind ASSETS to a separate static
directory containing index.html, the browser JS modules and
node_modules/solid-js/dist/solid.js at the path used by the import map.
Keep map binaries and build tools out of that directory.

The viewer uses explicit, single, closed byte ranges. Preserve 206 and Content-Range.
Serve gzip members as raw bytes without Content-Encoding. Map responses allow
five minutes of browser caching. Publish each bake under a fresh release hostname
or version all five URLs together to avoid mixing offsets across releases.
No edge cache is assumed. Run node verify-worker.mjs for local mock tests.

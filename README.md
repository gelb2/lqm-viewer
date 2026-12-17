# LQM 뷰어 — Solid 불변 상태 + 순수 리듀서 + WebGPU/WGSL(폴백 WebGL2) + 스케일 인덱스 부분 로딩

LocationQuest(서울 156타일 레이어 JSON)에서 3D 지오메트리를 빌드 타임에 구워 전용 메시 팩(`seoul.lqm`)으로 저장하고,
브라우저가 HTTP Range 요청으로 필요한 블록만 읽어 렌더링하는 로컬 뷰어입니다. 3D 라이브러리 의존성 없음(Three.js 제거).

## 실행

```sh
npm install                # solid-js(런타임, ~7KB) + playwright-core(검증용)
python make_lqm.py         # 원본 타일 JSON → seoul.lqm (약 30초)
node server.mjs            # http://127.0.0.1:43970/  (WebGPU 있으면 WGSL, 없으면 자동 WebGL2 폴백)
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
    - `schedule`: 가시 타일(프러스텀·거리·최대 90개) 계산 → 타일 추가/제거, 화면 픽셀 크기 기반 스케일 결정(히스테리시스 ±15%),
      스케일 전환 페이드 시작, 최대 3개 동시 작업 큐잉(프리페치 포함). 사라진 타일은 상태에서 제거(셸이 GPU 자원 회수).
    - `baseReady / scaleReady / jobFail`: **jobId가 현재 `state.jobs`에 있을 때만 반영** → 늦게 온 응답·언로드된 타일의 완료가 새 상태를 오염시키지 못함.
    - 카메라 액션(`camera.fly/home/zoomBy/north/toggle2d/zoomAt/dblzoom`), `layer.set`(타일·작업 초기화), `reset`(epoch 증가) 등.
  - `advance(state, now, dt, input) -> state`: fly 보간, 키보드/드래그 카메라, 페이드 알파(종료 시 이전 스케일 제거), near/far 클립.
- **`viewer.js` (명령형 셸)**
  - 이벤트 → `dispatch` → `reduce` → 상태 커밋 → **자원 diff sweep**(상태가 참조하지 않는 GPU 리소스 `destroy()`), 명령 실행.
  - 비동기 완료는 항상 이벤트로 환류하며, 자원 등록은 커밋 직전에만 수행해 sweep이 in-flight 자원을 건드리지 않음.
  - Solid `createSignal`(WorldState) + `createMemo`(HUD) + `createEffect`(DOM 텍스트/스타일) — 프레임 루프는 Solid 밖 rAF에서 `advance → render → (140ms) schedule`.
  - 조작: 좌드래그 이동, 우드래그 회전/기울기, 휠 커서 기준 확대, 더블클릭 fly-to, WASD/QE/RF, 나침반·2D/3D·홈·전체 화면·축척·좌표.
- **`materials.js` (셰이더 머티리얼 라이브러리)**: 절차적 재질을 GLSL 서브셋 DSL 한 벌로 작성하고 `toWGSL` 트랜스파일러로 **WGSL과 GLSL ES 3.00을 동시에 생성**.
  - 벽 11종: 타일 마감, 적/갈/짙은 벽돌(줄눈·벽돌별 색 변화·모서리 음영), 석재 블록, 스타코(균열·오염 흘림), 유리 커튼월(판별 반사·스팬드럴·멀리언), 아파트 타워(포인트 컬러 띠·층 슬래브 띠), 금속 패널(골·이음매), 한옥(회벽+석재 기단+목재 기둥/들보+창호 격자), 노출 콘크리트(거푸집 줄·타이홀).
  - 지붕 6종: 평지붕 방수/자갈, 옥상 녹화, 슬레이트, 한옥 기와(둥근 기와골·겹침·이끼), 금속 시트, 점토 기와.
  - 창 모듈: 뚫린 창(프레임·창틀·블라인드/커튼·창턱 그림자, 1층 상가 전면·간판 띠·점등), 띠창(커튼월 스팬드럴), 아파트 발코니(난간·분할 창).
  - 모든 재질이 `fwidth` 기반 픽셀 풋프린트(`fw`)로 줄눈을 AA하고, 멀어지면 평균 색으로 페이드(모아레 없음). 마지막에 비 흘림·지면 스플래시 오염.
- **`backend.js`**: `pickBackend(stage)` → WebGPU/WGSL(어댑터 있으면) 또는 WebGL2/GLSL ES 3.00(자동 폴백). 같은 자원 빌더 API(`makeUbo/buildTerrain/buildColored/buildBuilding/buildTrees/buildPoints/render`).
  건물 셰이더는 `materials.js` 라이브러리를 붙여 `matId`(6비트)·`seed`(10비트)·`kind`(0 벽 / 1 지붕 / `matId 63` 상자 LOD)로 분기. 상자 LOD는 높이 그라디언트.
- **`pack.js`**: LQM 팩 Range 로더(64KB 블록 gzip 해제·LRU 캐시), 파트 파서, CPU 디코더.
- **`math.js`**: 벡터·투영/뷰 행렬.

## 팩 포맷 (`LQM1`)

- 페이지 4096B, 블록 65536B 고정 슬롯(블록 i 파일 오프셋 = `dataStart + i*BLK`). 블록별 gzip(codec 1) 또는 raw(codec 0).
- 헤더 페이지 → 타일 디렉터리(32B/엔트리: level, tx, tz, partCount, flags, firstBlock, blockCount, payloadBytes) → 블록 테이블(12B) → 데이터.
- 타일 payload: 헤드 32B + 파트 테이블 20B×N(`kind, pal, scale, count, indexCount, byteOffset, byteLength`) + 파트 데이터.
  - `0` 표고 격자: `u32 cols, u32 rows, u16 dm[cols*rows]`
  - `1` 건물: 인터리브 16B/정점 = `unorm16x4` 위치(8B) + `unorm16x4` facade(8B: u·v = 0.05m 단위 표면 좌표, `matId | seed<<6`, kind 0 벽 / 1 지붕) + `u16` 인덱스. `pal 0` = 근접 메시(scale 0). 원천 속성(`structure`·`roof`·`use`·`role`·`floors`·`year`)으로 벽/지붕 재질을 고르고, `roof=pitched`는 박공지붕, `roof=hanok`은 한옥 벽+기와 우진각지붕을 생성, 평지붕은 캡을 지붕 재질로 표시. `pal 1` = 상자(scale 1~3, `matId 63`, 높이 그라디언트). 64KB 블록 경계 정렬. 팩 크기 208.0MB raw / 70.68MB stored(3,173블록).
  - `2` 수목 인스턴스(8B), `3` 시설점 인스턴스(8B)
  - `4` 랜드마크 컬러 메시(위치 unorm16x4 + rgba unorm8x4 + 인덱스) — 남산서울타워(타일 `-12_0`, dir flags bit0)
  - `5` 지면 컬러 메시(같은 레이아웃, alpha=재질ID: 1 잔디·2 물·3 아스팔트·4 포장·5 페인트)
- 좌표: 타일 로컬 x,z를 ±(타일반폭+160m) 범위 u16, y는 0~1024m u16.

## 검증

- `node verify-state.mjs` — 순수 상태 기계 11개 테스트(중복/늦은 완료 무시, 실패 기록, 레이어 토글, fly 보간 등, 브라우저 불필요)
- `node verify-scale.mjs` — 헤드리스 Chrome: 부팅→중거리→원거리→복귀 스트리밍(타일/스케일/바이트/랜드마크 유지)
- `FORCE_WEBGL=1 node verify-scale.mjs` — WebGL2 폴백 경로 동일 검증
- `node verify-ui.mjs` — 버튼·드래그·휠·더블클릭·키보드·나침반·홈·좌표

## 알려진 한계

- 원경 전체 도시(약 59타일, 약 1.8M tris)는 데스크톱 기준이며 모바일 60fps 예산에는 아직 무겁다(먼 거리 백드롭/병합 필요).
- 텍스처는 셰이더 절차 텍스처뿐(사진 KTX2 없음).

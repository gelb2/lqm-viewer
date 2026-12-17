# LQM 뷰어 — WebGPU/WGSL 구운 3D 메시 타일 팩 + 스케일 인덱스 부분 로딩

LocationQuest(서울 156타일 레이어 JSON)에서 3D 지오메트리를 빌드 타임에 구워 전용 메시 팩(`seoul.lqm`)으로 저장하고,
브라우저가 HTTP Range 요청으로 필요한 블록만 읽어 **WebGPU + WGSL**로 렌더링하는 로컬 뷰어입니다. Three.js 등 3D 라이브러리 의존성 없음.

## 실행

```sh
npm install                # 검증 스크립트용 playwright-core만 설치 (런타임 의존성 없음)
python make_lqm.py         # 원본 타일 JSON → seoul.lqm (약 30초)
node server.mjs            # http://127.0.0.1:43970/  (최신 Chrome/Edge 또는 WebGPU 지원 브라우저)
```

`make_lqm.py`의 `SRC`는 LocationQuest 저장소의 `game-map/public/cities/seoul/tiles`를 가리킵니다.
필요 패키지: Python 3 + numpy + mapbox-earcut.

## 팩 포맷 (`LQM1`)

- 페이지 4096B, 블록 65536B 고정 슬롯(블록 i 파일 오프셋 = `dataStart + i*BLK`). 블록별 gzip(codec 1) 또는 raw(codec 0).
- 헤더 페이지(4KB) → 타일 디렉터리(엔트리 32B: level, tx, tz, partCount, flags, firstBlock, blockCount, payloadBytes) → 블록 테이블(12B/블록) → 데이터.
- 타일 payload: 헤드 32B + 파트 테이블 20B×N(`kind u8, pal u8, scale u16, count u32, indexCount u32, byteOffset u32, byteLength u32`) + 파트 데이터.
- 파트 종류
  - `0` 표고 격자: `u32 cols, u32 rows, u16 dm[cols*rows]`
  - `1` 건물 메시(`pal 0` = 근접 벽·지붕, `pal 1` = 상자): WebGPU 정점 버퍼용 인터리브 `uint16x4 (qx,qy,qz,0)` × n (8B/정점) + `u16 idx[m]`
    - `scale 0`: 근접 메시 / `scale 1..3`: 면적·높이 기준으로 솎아낸 상자 LOD
    - 건물 파트는 64KB 블록 경계에 정렬되어 스케일 전환 시 그 스케일 블록만 Range 요청됨
  - `2` 수목 인스턴스(8B): x,z,y u16, species u8, scale u8
  - `3` 시설점 인스턴스(8B): x,z,y u16, kind u8, pad u8
  - `4` 랜드마크 컬러 메시: `uint16x4 pos × n` + `unorm8x4 rgba × n (a=재질ID)` + `u16 idx[m]` (남산서울타워, 타일 `-12_0`, dir flags bit0)
  - `5` 지면 컬러 메시(지형 제외 도로·녹지·물·횡단보도 등): `4`와 동일, alpha = 재질 ID(0 없음, 1 잔디, 2 물, 3 아스팔트, 4 포장, 5 페인트)
- 좌표 양자화: 타일 로컬 x,z를 `±(타일반폭+160m)` 범위에서 u16(unorm16x4로 0~1), y는 0~1024m에서 u16.

## 렌더러 (`viewer.js`, WebGPU/WGSL + WebGL2 폴백)

- 의존성 없는 렌더러. 부팅 시 `navigator.gpu.requestAdapter()`를 시도해 어댑터가 있으면 **WebGPU + WGSL** 백엔드를,
  없거나 초기화가 실패하면(가상머신·GPU 차단·구형 브라우저 등) 자동으로 **WebGL2 + GLSL ES 3.00** 폴백 백엔드를 사용한다.
  두 백엔드는 같은 팩·같은 파이프라인 5종·같은 컨트롤/스트리밍 로직을 공유하며 HUD 메시지에 현재 백엔드가 표시된다.
- WebGPU 경로: `navigator.gpu` → device/context, 명시적 `GPUBindGroupLayout`(global UBO + 타일 UBO), 렌더 패스 1개(4x MSAA + depth24plus).
- WebGL2 폴백 경로: VAO + 인터리브 정점(unorm16x4/unorm8x4), 인스턴스는 `vertexAttribDivisor`, MSAA는 컨텍스트 antialias, 깊이는 24비트 기본 깊이 버퍼.
- 파이프라인 5개: `building`(unorm16x4 위치, 높이 그라디언트·디더), `colored`(unorm16x4 + unorm8x4, 재질별 절차 텍스처: 잔디 노이즈/물결·글린트/아스팔트 그레인/페인트), `terrain`(float32 pos+normal, 높이·노이즈 색), `tree`·`point`(인스턴스 float32x4).
- 셰이더: WGSL. 조명식 통일(`0.58 + 0.24·max(n.y,0) + 0.52·max(N·L,0)`), 평면 법선은 `dpdx/dpdy` 크로스, 2면 처리(`front_facing`), 거리 안개, 디더 크로스페이드(`discard`).
- **스케일 인덱스(밉체인)**: 타일은 960m 고정. 화면 픽셀 크기 `px = 960·H/(2·tan(fov/2)·d)`로 스케일 결정(`px≥720→S0, ≥330→S1, ≥160→S2, 그 외 S3`), 히스테리시스 ±15%, 이웃 스케일 프리페치.
- 건물 스케일 교체 시 이전 메시 유지 → 230ms 디더 크로스페이드 → GPU 버퍼 destroy. 지형·지면·수목·시설은 공통 base 파트(스케일 무관).
- **랜드마크 영구 레이어**: 부팅 시 dir flags bit0 타일의 kind 4를 1회 로드, 타일 언로드와 무관하게 유지.
- 카메라·컨트롤 직접 구현(Three.js 없음): 좌드래그 이동(지면 그래브), 우드래그 회전/기울기, 휠 커서 기준 확대, 더블클릭 확대(fly-to), WASD/화살표 이동, Q/E 회전, R/F 기울기, +/- 확대, C 북쪽, Home 초기(남산타워).
  오버레이: 나침반(방위, 클릭 시 북쪽), +/−/홈/2D·3D/전체 버튼, 축척, 커서 위경도·타일 ID.
- 프러스텀 컬링(카메라가 타일 안/근처면 컬링 제외), 9km 거리 컷, 최대 90타일, 동시 3작업 큐, 블록 캐시 LRU 4000블록.

## 검증 스크립트 (헤드리스 Chrome + playwright-core, SwiftShader WebGPU)

- `node verify-scale.mjs` — 남산 시작 → 중거리 → 원거리 → 복귀 시 타일/스케일/요청 바이트/랜드마크 유지 확인
- `node verify-ui.mjs` — 확대·축소, 2D/3D, 우드래그, 좌드래그, 휠, 더블클릭, 키보드, 나침반, 홈, 좌표 표시 확인

## 알려진 한계

- 원경 전체 도시(약 59타일, 약 1.95M tris)는 데스크톱 기준이며 모바일 60fps 예산에는 아직 무겁다(먼 거리 백드롭/병합 필요).
- 텍스처는 셰이더 절차 텍스처뿐(사진 KTX2 없음).
- WebGPU가 없으면 WebGL2로 폴백한다(WebGL2도 없는 환경에서만 안내 메시지).

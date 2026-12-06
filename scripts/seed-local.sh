#!/usr/bin/env bash
# 로컬 개발용 테스트 데이터를 넣는다. 로컬 DB가 초기화된 뒤 다시 실행하면 된다. (이미 있으면 건너뜀)
#
#   npm run seed:local
#
# 필요: 로컬 MySQL(cartmate DB), 실행 중인 member 서비스(기본 http://localhost:8981) · product 서비스(기본 http://localhost:8982),
#   mysql · curl · openssl · shasum
#   판매글 등록 API(/api/sales-posts)는 product 서비스에 있고 판매자 로그인이 필요하다. 주소는 API_URL > PRODUCT_SERVICE_URL > 기본값.
#   로그인(/api/auth/login)은 member 서비스. 주소는 MEMBER_URL > MEMBER_SERVICE_URL > 기본값.
#   DB와 두 서비스 주소는 로컬(localhost · 127.0.0.1 · ::1)만 허용한다. 신뢰 기기 행을 직접 심으므로 다른 DB에는 절대 쓰지 않는다.
#   행은 서비스 DB에 직접 넣는다: 회원 · 배송지 · 판매자 · 신뢰 기기는 MEMBER_DB, 지갑은 PAYMENT_DB, 판매글 · 상품은 PRODUCT_DB.
#   셋 다 기본값은 DB_NAME(기본 cartmate) — 서비스들이 같은 DB를 쓰는 로컬 구성. 서비스별 DB로 띄웠다면
#   MEMBER_DB=cartmate_member PAYMENT_DB=cartmate_payment PRODUCT_DB=cartmate_product npm run seed:local
# 계정 비밀번호는 모두 test1234 (로컬 전용 테스트 값)
#   test@naver.com        ADMIN
#   buyer@example.test    BUYER
#   seller@example.test   SELLER  (테스트 판매글의 판매자)
set -euo pipefail

API_URL="${API_URL:-${PRODUCT_SERVICE_URL:-http://localhost:8982}}"
MEMBER_URL="${MEMBER_URL:-${MEMBER_SERVICE_URL:-http://localhost:8981}}"
DB_HOST="${DB_HOST:-127.0.0.1}"
DB_NAME="${DB_NAME:-cartmate}"
DB_USER="${DB_USER:-cartmate}"
DB_PASSWORD="${DB_PASSWORD:-cartmate}"
MEMBER_DB="${MEMBER_DB:-$DB_NAME}"
PAYMENT_DB="${PAYMENT_DB:-$DB_NAME}"
PRODUCT_DB="${PRODUCT_DB:-$DB_NAME}"

# test1234 의 bcrypt 해시 (BE BCryptPasswordEncoder 로 검증 가능한 형식)
PASSWORD_HASH='$2y$10$.GdXZqlMdvdHMkGnpmi90OXD/2k5zyh3A07HHYkG0mhdir5ek2ebS'

is_local_host() {
    case "$1" in localhost|127.0.0.1|::1|\[::1\]) return 0 ;; *) return 1 ;; esac
}
url_host() {
    local rest=${1#*://}
    rest=${rest%%/*}
    case "$rest" in \[*\]*) echo "${rest%%]*}]" ;; *) echo "${rest%%:*}" ;; esac
}
for target in "DB_HOST=$DB_HOST" "API_URL=$(url_host "$API_URL")" "MEMBER_URL=$(url_host "$MEMBER_URL")"; do
    if ! is_local_host "${target#*=}"; then
        echo "로컬이 아닌 주소라 멈춤: $target (이 스크립트는 로컬 DB · 서비스 전용)" >&2
        exit 1
    fi
done

# ~/.my.cnf나 MYSQL_HOST가 다른 호스트를 가리켜도 따라가지 않게 호스트와 TCP를 명시한다.
# 사용: sql <DB> <SQL>
sql() {
    MYSQL_PWD="$DB_PASSWORD" mysql --default-character-set=utf8mb4 -h "$DB_HOST" --protocol=TCP -u"$DB_USER" "$1" -N -e "$2"
}

# 회원가입 API는 휴대폰 인증(BE 로그에만 찍히는 인증번호)이 필요하고 비밀번호 규칙상 test1234 를 쓸 수 없어서,
# 회원과 지갑(회원가입 시 BE가 함께 만드는 행)을 DB에 직접 넣는다.
add_member() {
    local email=$1 nickname=$2 phone=$3 role=$4
    sql "$MEMBER_DB" "INSERT INTO member (created_at, updated_at, birth_date, email, nickname, password, phone, role, status)
         SELECT NOW(6), NOW(6), '1990-01-01', '$email', '$nickname', '$PASSWORD_HASH', '$phone', '$role', 'ACTIVE'
         WHERE NOT EXISTS (SELECT 1 FROM member WHERE email = '$email');"
    local member_id
    member_id=$(sql "$MEMBER_DB" "SELECT id FROM member WHERE email = '$email'")
    sql "$PAYMENT_DB" "INSERT INTO wallet (balance, created_at, member_id, updated_at, version)
         SELECT 0, NOW(6), $member_id, NOW(6), 0
         WHERE NOT EXISTS (SELECT 1 FROM wallet WHERE member_id = $member_id);"
    echo "회원: $email ($role)"
}

add_member 'test@naver.com' 'admin' '010-0000-0001' 'ADMIN'
add_member 'buyer@example.test' 'buyer' '010-0000-0002' 'BUYER'
add_member 'seller@example.test' 'seller' '010-0000-0003' 'SELLER'

# 구매자 기본 배송지 (주문서 자동 채움 확인용). 주소록 API가 없어 DB에 직접 넣는다.
sql "$MEMBER_DB" "INSERT INTO member_address (created_at, updated_at, basic_address, is_default, detail_address, receiver_name, receiver_phone, zip_code, member_id)
     SELECT NOW(6), NOW(6), '서울특별시 강남구 테헤란로 123', b'1', '4층 402호', '테스트 구매자', '010-0000-0002', '06234', m.id
     FROM member m
     WHERE m.email = 'buyer@example.test'
       AND NOT EXISTS (SELECT 1 FROM member_address a WHERE a.member_id = m.id AND a.is_default = b'1');"
echo "기본 배송지: buyer@example.test"

SELLER_ID=$(sql "$MEMBER_DB" "SELECT id FROM member WHERE email = 'seller@example.test'")

# 판매자 정보(seller). 배송 · 정산 API는 회원 role이 아니라 이 행으로 판매자를 판별한다(없으면 403 DELIVERY_SELLER_ONLY).
# 판매글의 sellerId(회원 id)와 seller.id를 같게 맞춘다. (BE가 둘을 같은 값으로 쓰는 동안)
sql "$MEMBER_DB" "INSERT INTO seller (id, created_at, updated_at, account_holder, account_number, bank_name, phone_number, seller_type, status, member_id)
     SELECT $SELLER_ID, NOW(6), NOW(6), '테스트판매자', '1002000000000', 'KB', '01000000003', 'INDIVIDUAL', 'ACTIVE', $SELLER_ID
     WHERE NOT EXISTS (SELECT 1 FROM seller WHERE member_id = $SELLER_ID);"
echo "판매자 정보: seller@example.test"

# 판매글(post_sales_post)과 상품(product_product)이 함께 있어야 장바구니 · 주문에 쓸 수 있다.
# 둘 중 하나라도 비어 있으면(BE 스키마 변경 · 테스트 정리 등으로 어긋난 상태) 이 판매자의 판매글을 지우고 다시 만든다.
POSTS=$(sql "$PRODUCT_DB" "SELECT COUNT(*) FROM post_sales_post WHERE seller_id = $SELLER_ID")
PRODUCTS=$(sql "$PRODUCT_DB" "SELECT COUNT(*) FROM product_product WHERE seller_id = $SELLER_ID")
if [ "$POSTS" -gt 0 ] && [ "$PRODUCTS" -gt 0 ]; then
    echo "판매글: ${POSTS}건(상품 ${PRODUCTS}건) 있음 → 건너뜀"
    exit 0
fi
sql "$PRODUCT_DB" "DELETE i FROM post_product_image i JOIN post_product p ON p.id = i.product_id JOIN post_sales_post s ON s.id = p.sales_post_id WHERE s.seller_id = $SELLER_ID;
     DELETE o FROM post_product_option o JOIN post_product p ON p.id = o.product_id JOIN post_sales_post s ON s.id = p.sales_post_id WHERE s.seller_id = $SELLER_ID;
     DELETE p FROM post_product p JOIN post_sales_post s ON s.id = p.sales_post_id WHERE s.seller_id = $SELLER_ID;
     DELETE FROM post_sales_post WHERE seller_id = $SELLER_ID;"

# 판매글은 BE API로 만든다. (상품 · 이미지 · 재고 테이블 동기화를 BE가 처리)
WORK_DIR=$(mktemp -d)
# 판매자로 로그인한다. 로그인은 메일 2차 인증을 거치므로, 신뢰 기기 토큰(쿠키 trustedDevice)을 DB에 잠깐 등록해 건너뛴다.
# BE는 토큰의 SHA-256(hex)만 저장한다. 로그인 때 BE가 토큰을 바꿔 쓰고, 끝나면 이 행을 지운다.
DEVICE_TOKEN=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')
DEVICE_HASH=$(printf '%s' "$DEVICE_TOKEN" | shasum -a 256 | cut -d' ' -f1)
# 행을 넣기 전에 정리부터 걸어 둔다(넣는 도중 중단돼도 지워지게).
trap 'sql "$MEMBER_DB" "DELETE FROM trusted_device WHERE member_id = $SELLER_ID AND device_name = '"'"'seed-local'"'"';" || true; rm -rf "$WORK_DIR"' EXIT
# BE는 KST(serverTimezone=Asia/Seoul) 벽시계 값으로 만료를 비교한다. MySQL 세션 시간대가 UTC여도 맞게 같은 요청 안에서 KST로 맞춘다.
sql "$MEMBER_DB" "SET time_zone = '+09:00';
     INSERT INTO trusted_device (created_at, updated_at, device_name, expires_at, last_used_at, member_id, token_hash)
     VALUES (NOW(6), NOW(6), 'seed-local', NOW(6) + INTERVAL 10 MINUTE, NOW(6), $SELLER_ID, '$DEVICE_HASH');"
LOGIN_STATUS=$(curl -sS -o "$WORK_DIR/login.json" -w '%{http_code}' -c "$WORK_DIR/cookies.txt" -b "trustedDevice=$DEVICE_TOKEN" \
    -H 'Content-Type: application/json' -X POST "$MEMBER_URL/api/auth/login" \
    -d '{"email":"seller@example.test","password":"test1234","remember":false}')
if [ "$LOGIN_STATUS" -ge 300 ] || ! grep -q accessToken "$WORK_DIR/cookies.txt"; then
    echo "판매자 로그인 실패($LOGIN_STATUS)" >&2
    cat "$WORK_DIR/login.json" >&2
    echo >&2
    exit 1
fi

# 1x1 PNG
printf '\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\x0f\x00\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82' > "$WORK_DIR/img.png"

post() {
    local title=$1 products=$2 image_count=$3
    printf '{"sellerId":%s,"title":"%s","content":"[테스트 데이터] %s","productList":[%s]}' \
        "$SELLER_ID" "$title" "$title" "$products" > "$WORK_DIR/req.json"
    local images=()
    for _ in $(seq 1 "$image_count"); do images+=(-F "images=@$WORK_DIR/img.png;type=image/png"); done
    local status
    status=$(curl -sS -o "$WORK_DIR/res.json" -w '%{http_code}' -b "$WORK_DIR/cookies.txt" -X POST "$API_URL/api/sales-posts" \
        -F "request=@$WORK_DIR/req.json;type=application/json" "${images[@]}")
    if [ "$status" -ge 300 ]; then
        echo "판매글 등록 실패($status): $title" >&2
        cat "$WORK_DIR/res.json" >&2
        echo >&2
        exit 1
    fi
}

# 상품마다 재고(inventoryList)가 하나 이상 있어야 등록된다. 옵션 없는 기본 재고 100개.
product() {
    printf '{"categoryId":%s,"name":"%s","description":"%s 상세 설명","basePrice":%s,"productImageList":[{"imageSeq":1}],"inventoryList":[{"optionList":[],"additionalPrice":0,"stockQuantity":100}]}' "$3" "$1" "$1" "$2"
}

i=0
while IFS='|' read -r title name price category; do
    post "$title" "$(product "$name" "$price" "$category")" 1
    i=$((i + 1))
done <<'EOF'
[테스트] 프로 에어로 축구 유니폼 세트|에어로 유니폼 상하의|31500|1
[테스트] 하이퍼비전 공인구 5호|하이퍼비전 공인구|39000|2
[테스트] 프로 터프 TF 풋살화|터프 풋살화|72980|3
[테스트] 클럽 골키퍼 장갑|골키퍼 장갑|25000|4
[테스트] 농구 팀 저지 커스텀|농구 저지|28500|1
[테스트] 러닝 경량 싱글렛|러닝 싱글렛|19900|1
[테스트] 야구 연습용 배트|연습용 배트|45000|4
[테스트] 신가드 프로텍터 세트|신가드 세트|15000|4
[테스트] 축구 트레이닝 하프집업|하프집업 탑|33000|1
[테스트] 풋살 팀 조끼 10벌 세트|팀 조끼|12000|1
EOF

# 상품이 2종인 판매글 (상세 화면의 상품 선택 확인용)
for n in 11 12 13 14 15; do
    post "[테스트] 팀 트레이닝 세트 $n" "$(product "트레이닝 상의 $n" $((n * 1000)) 1),$(product "트레이닝 하의 $n" $((n * 1500)) 1)" 2
    i=$((i + 1))
done

echo "판매글: ${i}건 생성"

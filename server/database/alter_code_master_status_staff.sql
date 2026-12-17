-- ============================================================
-- 학생 상태 '직원' (STATUS_STAFF) 추가
--
-- 퇴원생이 나중에 학원 직원으로 들어오는 경우, 학생 관리 화면에서
-- '퇴원' 대신 '직원'으로 보이게 한다. 상태 변경 대화상자와 목록
-- 필터는 code_master STATUS 그룹을 그대로 그리므로 이 행만 있으면
-- 선택지에 나타난다.
--
-- 정렬은 기존 퍼널(잠재~보류, 1~9) 뒤에 10으로 둔다.
-- 집계·필터에서는 퇴원과 같이 취급하고, 표시만 '직원'이다.
--
-- ★ 운영 DB에 바로 실행하지 말 것. 사람이 내용을 확인한 뒤 적용한다.
--   이 스크립트는 앱 배포로 자동 실행되지 않는다.
--   여러 번 실행해도 같은 결과가 된다 (code_id PK).
-- ============================================================

USE jysk;

INSERT INTO code_master (
    code_id, code_group, code_value, code_name, description, sort_order, is_active
) VALUES (
    'STATUS_STAFF', 'STATUS', 'STAFF', '직원', '퇴원 후 학원 직원', 10, 1
)
ON DUPLICATE KEY UPDATE
    code_group = VALUES(code_group),
    code_value = VALUES(code_value),
    code_name = VALUES(code_name),
    description = VALUES(description),
    sort_order = VALUES(sort_order),
    is_active = 1,
    deleted_at = NULL;

-- 확인: STATUS 그룹에 '직원'이 보여야 한다.
SELECT code_id, code_name, sort_order, is_active
FROM code_master
WHERE code_group = 'STATUS'
ORDER BY sort_order;

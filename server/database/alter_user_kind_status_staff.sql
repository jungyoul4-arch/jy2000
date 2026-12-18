-- ============================================================
-- 상태 '직원' : User.kind 를 일반직원(7)으로 옮긴다
--
-- 배경
--   User.kind 정의 — 1=관리자 2=학생 3=선생님 4=학부모 5=상담원 6=사감 7=일반직원
--
--   먼저 들어간 변경(alter_code_master_status_staff.sql)은 '직원'을 학생으로
--   둔 채 퇴원과 같이 묶었다. kind=2, active_flag=0 그대로였다.
--   그래서 직원이 된 사람이 학생 관리 목록에 계속 남았다.
--
--   바뀐 사양은 이렇다. 상태를 '직원'으로 바꾸면
--     User.kind        = 7 (일반직원)
--     User.active_flag = 1
--   이 사람은 학생 관리 목록에 나오지 않고 직원 관리 목록에 나온다.
--
--   student_info 행은 지우지 않는다. 전환율 집계와 상담 이력이 그 행을
--   보고 센다. status_code 는 'STATUS_STAFF' 로 남는다.
--
-- 이 스크립트가 하는 일
--   이미 '직원'으로 바꿔 둔 사람(status_code='STATUS_STAFF' 인데 아직
--   kind=2)을 새 사양에 맞춘다. 앞으로의 변경은 API 가 알아서 한다.
--
-- 선행: alter_code_master_status_staff.sql
--       fix_user_active_flag_trigger_status_staff.sql
--
-- ★ 운영 DB에 바로 실행하지 말 것. 1번으로 대상을 먼저 눈으로 확인한다.
--   이 스크립트는 앱 배포로 자동 실행되지 않는다.
-- ============================================================

USE jysk;

-- ------------------------------------------------------------
-- 1. 대상 확인 (먼저 이것만 돌려 본다)
-- ------------------------------------------------------------
SELECT
    u.user_id,
    u.name,
    u.kind,
    u.active_flag,
    si.status_code,
    si.withdraw_date
FROM User u
JOIN student_info si ON si.student_id = u.user_id
WHERE si.status_code = 'STATUS_STAFF'
  AND u.kind = 2
ORDER BY u.name;

-- ------------------------------------------------------------
-- 2. kind / active_flag 이관
--
-- kind 와 active_flag 를 반드시 한 문장에서 바꾼다. 나눠 쓰면 kind 가 아직
-- 2인 사이에 trg_user_active_flag_change 가 돌아 student_info 를 건드린다.
-- 한 문장이면 트리거가 보는 NEW.kind 는 7이라 아예 돌지 않는다.
-- ------------------------------------------------------------
UPDATE User u
JOIN student_info si ON si.student_id = u.user_id
SET u.kind = 7,
    u.active_flag = 1,
    u.updated_at = NOW()
WHERE si.status_code = 'STATUS_STAFF'
  AND u.kind = 2;

-- ------------------------------------------------------------
-- 3. 결과 확인
--    - '직원(kind=7)' 수가 2번에서 바뀐 행 수만큼 늘어야 한다
--    - '아직 학생으로 남은 직원' 은 0이어야 한다
-- ------------------------------------------------------------
SELECT '직원 상태 + kind=7' AS category, COUNT(*) AS count
FROM User u
JOIN student_info si ON si.student_id = u.user_id
WHERE si.status_code = 'STATUS_STAFF' AND u.kind = 7

UNION ALL

SELECT '아직 학생으로 남은 직원 (0이어야 함)' AS category, COUNT(*) AS count
FROM User u
JOIN student_info si ON si.student_id = u.user_id
WHERE si.status_code = 'STATUS_STAFF' AND u.kind = 2

UNION ALL

SELECT '직원 상태인데 active_flag=0 (0이어야 함)' AS category, COUNT(*) AS count
FROM User u
JOIN student_info si ON si.student_id = u.user_id
WHERE si.status_code = 'STATUS_STAFF' AND u.active_flag = 0;

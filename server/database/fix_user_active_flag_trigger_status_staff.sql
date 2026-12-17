-- ============================================================
-- trg_user_active_flag_change : '직원'은 재원으로 덮어쓰지 않음
--
-- 배경
--   User.active_flag 가 0 → 1 이면 트리거가 student_info.status_code 를
--   '재원'(STATUS_ENROLLED)으로 바꾼다. 등록/재원은 이미 제외돼 있다.
--   (fix_user_active_flag_trigger.sql)
--
--   '직원'(STATUS_STAFF)은 퇴원생이 학원 직원으로 들어온 기록이다.
--   정율톡 등에서 active_flag 만 1로 켜지면 그 기록이 '재원'으로
--   되돌아간다. 퇴원과 달리, 직원을 다시 학생으로 받는 일은
--   상태 변경 화면에서 '재원'을 고를 때만 일어나야 한다.
--
-- 결정
--   active_flag 0 → 1 : 등록/재원/직원은 그대로 둔다. 그 외는 재원.
--   active_flag 1 → 0 : 기존과 같다. 재원인 경우에만 퇴원.
--                      직원은 재원이 아니므로 퇴원으로 바뀌지 않는다.
--
-- 선행: alter_code_master_status_staff.sql
--   코드 행이 없어도 트리거 조건은 동작한다. 화면 선택지는 코드가 있어야 한다.
--
-- ★ 운영 DB에 바로 실행하지 말 것. 사람이 내용을 확인한 뒤 적용한다.
--   이 스크립트는 앱 배포로 자동 실행되지 않는다.
--   학생 행은 수정하지 않는다. 트리거만 다시 만든다.
-- ============================================================

USE jysk;

-- 1. 수정 전 트리거 확인
SHOW TRIGGERS LIKE 'User';

-- 2. 트리거 재생성
DROP TRIGGER IF EXISTS trg_user_active_flag_change;

DELIMITER //

CREATE TRIGGER trg_user_active_flag_change
AFTER UPDATE ON User
FOR EACH ROW
BEGIN
    IF NEW.kind = 2 AND OLD.active_flag != NEW.active_flag THEN
        IF NEW.active_flag = 1 THEN
            -- 활성화: 재원으로 변경 (이미 등록/재원/직원이면 건드리지 않음)
            UPDATE student_info
            SET status_code = 'STATUS_ENROLLED',
                enroll_date = COALESCE(enroll_date, CURDATE())
            WHERE student_id = NEW.user_id
              AND status_code NOT IN ('STATUS_ENROLLED', 'STATUS_REGISTER', 'STATUS_STAFF');
        ELSE
            -- 비활성화: 퇴원으로 변경 (기존 재원인 경우만)
            UPDATE student_info
            SET status_code = 'STATUS_WITHDRAW',
                withdraw_date = COALESCE(withdraw_date, CURDATE())
            WHERE student_id = NEW.user_id
              AND status_code = 'STATUS_ENROLLED';
        END IF;
    END IF;
END//

DELIMITER ;

-- 3. 수정 후 확인 (ACTION_STATEMENT 에 STATUS_STAFF 가 보여야 한다)
SHOW TRIGGERS LIKE 'User';

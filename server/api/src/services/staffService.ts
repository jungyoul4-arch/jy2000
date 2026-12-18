import pool from '../config/database';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import type { PoolConnection } from 'mysql2/promise';
import { AppError } from '../middlewares/errorHandler';
import { cleanPhone, buildNamePhoneSearch } from '../utils/phone';

// User.kind. 1=관리자 2=학생 3=선생님 4=학부모 5=상담원 6=사감 7=일반직원
const USER_KIND_STUDENT = 2;

export interface Staff {
  user_id: number;
  name: string;
  kind: number;
  kind_name: string;
  phone: string;
  email?: string;
  first_contact_date?: string;
  reg_dt: string;
  last_login_dt?: string;
  active_flag: number;
}

export interface StaffListQuery {
  page?: number;
  perPage?: number;
  sort?: string;
  order?: 'asc' | 'desc';
  search?: string;
}

export interface StaffCreate {
  name: string;
  phone: string;
  kind: number;
  email?: string;
}

// kind 값을 역할명으로 변환
const getKindName = (kind: number): string => {
  switch (kind) {
    case 1: return '관리자';
    // 2는 직원 목록에 없다. 역할을 '학생'으로 되돌린 직후 응답에만 쓰인다.
    case 2: return '학생';
    case 3: return '선생님';
    case 5: return '상담원';
    case 6: return '사감';
    case 7: return '일반직원';
    default: return '알 수 없음';
  }
};

export class StaffService {
  // 직원 목록 조회 (kind IN (1, 3, 5, 6, 7))
  async getList(query: StaffListQuery): Promise<{ data: Staff[]; total: number }> {
    const page = query.page || 1;
    const perPage = query.perPage || 20;
    const offset = (page - 1) * perPage;
    const sort = query.sort || 'name';
    const order = query.order || 'asc';

    // Build WHERE clause
    const conditions: string[] = [
      'kind IN (1, 3, 5, 6, 7)'
    ];
    const params: any[] = [];

    if (query.search) {
      const { clause, params: searchParams } = buildNamePhoneSearch(query.search, {
        name: 'name',
        phone: 'phone',
      });
      conditions.push(clause);
      params.push(...searchParams);
    }

    const whereClause = conditions.join(' AND ');

    // Sort column mapping
    const sortColumnMap: Record<string, string> = {
      'name': 'name',
      'kind': 'kind',
      'reg_dt': 'reg_dt',
      'last_login_dt': 'last_login_dt'
    };
    const sortColumn = sortColumnMap[sort] || 'name';
    const sortOrder = order === 'desc' ? 'DESC' : 'ASC';

    // 역할순 정렬 시 같은 역할 내에서 이름순으로 2차 정렬
    const orderByClause = sort === 'kind'
      ? `${sortColumn} ${sortOrder}, name ASC`
      : `${sortColumn} ${sortOrder}`;

    // Count query
    const countSql = `
      SELECT COUNT(*) as total
      FROM User
      WHERE ${whereClause}
    `;

    // Data query
    const dataSql = `
      SELECT
        user_id,
        name,
        kind,
        phone,
        email,
        reg_dt,
        last_login_dt,
        active_flag
      FROM User
      WHERE ${whereClause}
      ORDER BY ${orderByClause}
      LIMIT ? OFFSET ?
    `;

    const [countResult] = await pool.query<RowDataPacket[]>(countSql, params);
    const total = countResult[0].total;

    const [rows] = await pool.query<RowDataPacket[]>(dataSql, [...params, perPage, offset]);

    // kind_name 추가
    const data = rows.map(row => ({
      ...row,
      kind_name: getKindName(row.kind)
    })) as Staff[];

    return { data, total };
  }

  // 직원 상세 조회
  async getById(userId: number): Promise<Staff> {
    const sql = `
      SELECT
        user_id,
        name,
        kind,
        phone,
        email,
        reg_dt,
        last_login_dt,
        active_flag
      FROM User
      WHERE user_id = ? AND kind IN (1, 3, 5, 6, 7)
    `;

    const [rows] = await pool.query<RowDataPacket[]>(sql, [userId]);

    if (rows.length === 0) {
      throw new AppError('Staff not found', 404);
    }

    const staff = rows[0] as Staff;
    staff.kind_name = getKindName(staff.kind);

    return staff;
  }

  // 직원 등록
  async create(data: StaffCreate): Promise<Staff> {
    // 전화번호 중복 확인
    const [existing] = await pool.query<RowDataPacket[]>(
      'SELECT user_id FROM User WHERE phone = ?',
      [cleanPhone(data.phone)]
    );

    if (existing.length > 0) {
      throw new AppError('Phone number already exists', 400);
    }

    const [result] = await pool.query<ResultSetHeader>(
      `INSERT INTO User (name, kind, phone, email, user_pw_hash, active_flag, reg_dt)
       VALUES (?, ?, ?, '', '', 1, NOW())`,
      [data.name, data.kind, cleanPhone(data.phone)]
    );

    return this.getById(result.insertId);
  }

  // 직원 수정
  async update(userId: number, data: Partial<StaffCreate>): Promise<Staff> {
    // 직원 존재 확인
    const [existing] = await pool.query<RowDataPacket[]>(
      'SELECT user_id FROM User WHERE user_id = ? AND kind IN (1, 3, 5, 6, 7)',
      [userId]
    );

    if (existing.length === 0) {
      throw new AppError('Staff not found', 404);
    }

    // 전화번호 중복 확인 (자신 제외)
    if (data.phone) {
      const [phoneExists] = await pool.query<RowDataPacket[]>(
        'SELECT user_id FROM User WHERE phone = ? AND user_id != ?',
        [cleanPhone(data.phone), userId]
      );

      if (phoneExists.length > 0) {
        throw new AppError('Phone number already exists', 400);
      }
    }

    const updates: string[] = ['updated_at = NOW()'];
    const params: any[] = [];

    if (data.name) {
      updates.push('name = ?');
      params.push(data.name);
    }
    if (data.phone) {
      updates.push('phone = ?');
      params.push(cleanPhone(data.phone));
    }
    if (data.kind) {
      updates.push('kind = ?');
      params.push(data.kind);
    }

    params.push(userId);

    // 역할을 '학생'으로 바꾸면 이 사람은 더 이상 직원이 아니다. User.kind 만
    // 바꾸면 학생 관리 목록에 나오지 않는다 — 그 목록은 student_info 를
    // 조인하기 때문이다. 두 테이블을 한 트랜잭션에서 같이 맞춘다.
    const becomesStudent = data.kind === USER_KIND_STUDENT;

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();

      await connection.query<ResultSetHeader>(
        `UPDATE User SET ${updates.join(', ')} WHERE user_id = ?`,
        params
      );

      if (becomesStudent) {
        await this.restoreStudentRecord(connection, userId);
      }

      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }

    // getById 는 직원(kind IN (1,3,5,6,7))만 찾는다. 학생으로 돌려보낸
    // 사람은 거기서 404가 되므로 kind 조건 없이 읽어 돌려준다.
    return becomesStudent ? this.getUserAsStaff(userId) : this.getById(userId);
  }

  /**
   * 역할을 '학생'(kind=2)으로 되돌릴 때 student_info 를 맞춘다.
   *
   * 상태를 '직원'으로 바꿔 넘어온 사람은 student_info 행이 그대로 남아 있다
   * (status_code='STATUS_STAFF'). 그 상태를 풀어 줘야 학생 관리 목록에서
   * '직원'이 아닌 제 상태로 보인다. 학생이었던 적이 없는 직원은 행 자체가
   * 없으므로 새로 만든다. 없으면 학생 목록에 끝내 나오지 않는다.
   *
   * 상태는 User.active_flag 를 따른다. 1이면 재원, 0이면 잠재 —
   * trg_user_student_insert / trg_user_active_flag_change 가 쓰는 규칙과 같다.
   * STATUS_STAFF 가 아닌 행은 건드리지 않는다. 퇴원 이력 등은 그대로 둔다.
   */
  private async restoreStudentRecord(connection: PoolConnection, userId: number): Promise<void> {
    const [userRows] = await connection.query<RowDataPacket[]>(
      'SELECT active_flag FROM User WHERE user_id = ?',
      [userId]
    );
    const isActive = userRows[0]?.active_flag === 1;

    const [studentRows] = await connection.query<RowDataPacket[]>(
      'SELECT student_id FROM student_info WHERE student_id = ?',
      [userId]
    );

    if (studentRows.length === 0) {
      if (isActive) {
        await connection.query<ResultSetHeader>(
          `INSERT INTO student_info (student_id, status_code, enroll_date)
           VALUES (?, 'STATUS_ENROLLED', CURDATE())`,
          [userId]
        );
      } else {
        await connection.query<ResultSetHeader>(
          `INSERT INTO student_info (student_id, status_code)
           VALUES (?, 'STATUS_PROSPECT')`,
          [userId]
        );
      }
      return;
    }

    if (isActive) {
      await connection.query<ResultSetHeader>(
        `UPDATE student_info
         SET status_code = 'STATUS_ENROLLED',
             enroll_date = COALESCE(enroll_date, CURDATE()),
             deleted_at = NULL,
             updated_at = NOW()
         WHERE student_id = ? AND status_code = 'STATUS_STAFF'`,
        [userId]
      );
    } else {
      await connection.query<ResultSetHeader>(
        `UPDATE student_info
         SET status_code = 'STATUS_PROSPECT',
             deleted_at = NULL,
             updated_at = NOW()
         WHERE student_id = ? AND status_code = 'STATUS_STAFF'`,
        [userId]
      );
    }
  }

  /** kind 조건 없이 User 한 행을 Staff 모양으로 읽는다. */
  private async getUserAsStaff(userId: number): Promise<Staff> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT user_id, name, kind, phone, email, reg_dt, last_login_dt, active_flag
       FROM User
       WHERE user_id = ?`,
      [userId]
    );

    if (rows.length === 0) {
      throw new AppError('Staff not found', 404);
    }

    const staff = rows[0] as Staff;
    staff.kind_name = getKindName(staff.kind);

    return staff;
  }

  // 직원 활성/비활성 토글
  async toggleActive(userId: number): Promise<Staff> {
    const [existing] = await pool.query<RowDataPacket[]>(
      'SELECT user_id, active_flag FROM User WHERE user_id = ? AND kind IN (1, 3, 5, 6, 7)',
      [userId]
    );

    if (existing.length === 0) {
      throw new AppError('Staff not found', 404);
    }

    const newActiveFlag = existing[0].active_flag === 1 ? 0 : 1;

    await pool.query(
      'UPDATE User SET active_flag = ?, updated_at = NOW() WHERE user_id = ?',
      [newActiveFlag, userId]
    );

    return this.getById(userId);
  }

  // 직원 삭제 (hard delete)
  async delete(userId: number): Promise<void> {
    const [existing] = await pool.query<RowDataPacket[]>(
      'SELECT user_id FROM User WHERE user_id = ? AND kind IN (1, 3, 5, 6, 7)',
      [userId]
    );

    if (existing.length === 0) {
      throw new AppError('Staff not found', 404);
    }

    await pool.query(
      'DELETE FROM User WHERE user_id = ?',
      [userId]
    );
  }
}

export default new StaffService();

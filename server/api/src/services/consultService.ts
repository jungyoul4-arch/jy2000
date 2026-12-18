import pool from '../config/database';
import { RowDataPacket, ResultSetHeader } from 'mysql2';
import {
  Consult,
  ConsultCreate,
  ConsultListQuery,
  InquiryStudentLookup,
  NewInquiryCreate,
  NewInquiryResult,
  NEW_INQUIRY_CONSULT_TYPE_CODE,
} from '../types';
import { AppError } from '../middlewares/errorHandler';
import { cleanPhone, buildNamePhoneSearch } from '../utils/phone';

// 일정 캘린더 연동 대상 채널
// 전화(CHANNEL_PHONE) -> '전화상담' 카테고리, 방문(CHANNEL_VISIT) -> 시간대 슬롯
const CHANNEL_PHONE = 'CHANNEL_PHONE';
const CHANNEL_VISIT = 'CHANNEL_VISIT';

// 캘린더에 표시되는 상담 시각 범위 (시간대 슬롯 10-11 ~ 9-10)
const CALENDAR_MIN_HOUR = 10;
const CALENDAR_MAX_HOUR = 21;

// 연동 일정의 일정 유형: 1 = 상담 (노란색)
const CONSULT_EVENT_TYPE_ID = 1;

const pad2 = (value: number) => value.toString().padStart(2, '0');

export class ConsultService {
  // ============================================================
  // 일정 캘린더 연동
  // ============================================================

  /**
   * 상담 채널/시각에 해당하는 일정 캘린더 카테고리를 찾는다.
   *
   * - 전화상담: '전화상담' 카테고리 (CONSULT)
   * - 방문상담: 상담 시각에 해당하는 시간대 슬롯 (10-11 ~ 9-10)
   * - 그 외 채널이거나 시각이 10~21시를 벗어나면 null (캘린더에 표시하지 않음)
   */
  private async findCalendarCategory(
    channelCode: string | null | undefined,
    hour: number
  ): Promise<{ category_id: number; category_type: string } | null> {
    if (hour < CALENDAR_MIN_HOUR || hour > CALENDAR_MAX_HOUR) {
      return null;
    }

    if (channelCode === CHANNEL_PHONE) {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT category_id, category_type FROM schedule_category
         WHERE category_type = 'CONSULT' AND deleted_at IS NULL AND is_active = 1
         ORDER BY sort_order ASC LIMIT 1`
      );
      return rows.length > 0 ? (rows[0] as any) : null;
    }

    if (channelCode === CHANNEL_VISIT) {
      // 시간대 슬롯 카테고리에서 시작 시각이 일치하는 것을 찾는다 ("2-3" -> 14시)
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT category_id, category_name, category_type FROM schedule_category
         WHERE category_type = 'TIME_SLOT' AND deleted_at IS NULL AND is_active = 1
         ORDER BY sort_order ASC`
      );

      for (const row of rows) {
        const timeMatch = String(row.category_name).match(/^(\d+)-/);
        if (!timeMatch) continue;

        const startHour = parseInt(timeMatch[1], 10);
        const hour24 = startHour < 10 ? startHour + 12 : startHour;

        if (hour24 === hour) {
          return { category_id: row.category_id, category_type: row.category_type };
        }
      }
    }

    return null;
  }

  /**
   * 상담 기록을 일정 캘린더에 반영한다 (등록/수정 공용).
   *
   * 이미 연동된 일정이 있으면 갱신하고, 없으면 새로 만든다.
   * 캘린더 대상이 아닌 상담(채널 미지정, 시각 범위 밖)이면 기존 연동 일정을 삭제한다.
   */
  private async syncToCalendar(consultId: number, userId: number): Promise<void> {
    const [consultRows] = await pool.query<RowDataPacket[]>(
      `SELECT consult_id, student_id, consult_date, channel_code, tc_id, content
       FROM consult WHERE consult_id = ? AND deleted_at IS NULL`,
      [consultId]
    );

    const consult = consultRows[0];
    if (!consult) return;

    const consultDate: Date = consult.consult_date instanceof Date
      ? consult.consult_date
      : new Date(consult.consult_date);

    if (Number.isNaN(consultDate.getTime())) return;

    const hour = consultDate.getHours();
    const minute = consultDate.getMinutes();
    const eventDate = `${consultDate.getFullYear()}-${pad2(consultDate.getMonth() + 1)}-${pad2(consultDate.getDate())}`;

    const category = await this.findCalendarCategory(consult.channel_code, hour);

    // 기존 연동 일정 조회
    const [eventRows] = await pool.query<RowDataPacket[]>(
      'SELECT event_id FROM schedule_event WHERE consult_id = ? AND deleted_at IS NULL',
      [consultId]
    );
    const existingEventId = eventRows[0]?.event_id as number | undefined;

    // 캘린더 대상이 아니면 기존 연동 일정을 정리
    if (!category) {
      if (existingEventId) {
        await pool.query(
          'UPDATE schedule_event SET deleted_at = NOW(), updated_by = ? WHERE event_id = ?',
          [userId, existingEventId]
        );
      }
      return;
    }

    // 전화상담 카테고리는 카테고리명에 시각이 없으므로 event_hour에 저장
    const eventHour = category.category_type === 'CONSULT' ? hour : null;

    if (existingEventId) {
      await pool.query(
        `UPDATE schedule_event
         SET category_id = ?, event_date = ?, event_hour = ?, event_minute = ?,
             content = ?, student_id = ?, tc_id = ?, updated_by = ?
         WHERE event_id = ?`,
        [
          category.category_id,
          eventDate,
          eventHour,
          minute,
          consult.content,
          consult.student_id,
          consult.tc_id,
          userId,
          existingEventId,
        ]
      );
      return;
    }

    await pool.query(
      `INSERT INTO schedule_event (
         category_id, event_type_id, event_date, event_hour, event_minute,
         content, student_id, tc_id, consult_id, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        category.category_id,
        CONSULT_EVENT_TYPE_ID,
        eventDate,
        eventHour,
        minute,
        consult.content,
        consult.student_id,
        consult.tc_id,
        consultId,
        userId,
      ]
    );
  }

  // 상담 목록 조회
  async getList(query: ConsultListQuery): Promise<{ data: Consult[]; total: number }> {
    const page = query.page || 1;
    const perPage = query.perPage || 20;
    const offset = (page - 1) * perPage;
    const sort = query.sort || 'consult_date';
    const order = query.order || 'desc';

    // Build WHERE clause
    const conditions: string[] = ['c.deleted_at IS NULL'];
    const params: any[] = [];

    if (query.student_id) {
      conditions.push('c.student_id = ?');
      params.push(query.student_id);
    }

    if (query.tc_id) {
      conditions.push('c.tc_id = ?');
      params.push(query.tc_id);
    }

    if (query.consult_type_code) {
      conditions.push('c.consult_type_code = ?');
      params.push(query.consult_type_code);
    }

    if (query.consult_result_code) {
      conditions.push('c.consult_result_code = ?');
      params.push(query.consult_result_code);
    }

    if (query.from_date) {
      conditions.push('DATE(c.consult_date) >= ?');
      params.push(query.from_date);
    }

    if (query.to_date) {
      conditions.push('DATE(c.consult_date) <= ?');
      params.push(query.to_date);
    }

    if (query.search) {
      const { clause, params: searchParams } = buildNamePhoneSearch(query.search, {
        name: 'u.name',
        phone: 'u.phone',
      });
      conditions.push(clause);
      params.push(...searchParams);
    }

    const whereClause = conditions.join(' AND ');

    // Allowed sort columns
    const allowedSorts = ['consult_id', 'consult_date', 'created_at', 'next_consult_date'];
    const sortColumn = allowedSorts.includes(sort) ? sort : 'consult_date';
    const sortOrder = order === 'asc' ? 'ASC' : 'DESC';

    // Count query
    const countSql = `
      SELECT COUNT(*) as total
      FROM consult c
      JOIN student_info s ON c.student_id = s.student_id
      JOIN User u ON s.student_id = u.user_id
      WHERE ${whereClause}
    `;

    // Data query
    const dataSql = `
      SELECT
        c.consult_id,
        c.student_id,
        u.name as student_name,
        u.phone as student_phone,
        c.consult_type_code,
        ct.code_name as consult_type_name,
        DATE_FORMAT(c.consult_date, '%Y-%m-%d %H:%i:%s') as consult_date,
        c.consult_duration,
        c.channel_code,
        ch.code_name as channel_name,
        c.inquiry_source_code,
        isc.code_name as inquiry_source_name,
        c.tc_id,
        tc.name as tc_name,
        c.selector_name,
        c.content,
        c.student_needs,
        c.consult_result_code,
        cr.code_name as consult_result_name,
        c.result_detail,
        c.next_action_code,
        na.code_name as next_action_name,
        c.next_action_detail,
        DATE_FORMAT(c.next_consult_date, '%Y-%m-%d %H:%i:%s') as next_consult_date,
        c.interest_subject,
        c.interest_program,
        c.created_at,
        c.updated_at
      FROM consult c
      JOIN student_info s ON c.student_id = s.student_id
      JOIN User u ON s.student_id = u.user_id
      LEFT JOIN code_master ct ON c.consult_type_code = ct.code_id
      LEFT JOIN code_master ch ON c.channel_code = ch.code_id
      LEFT JOIN code_master isc ON c.inquiry_source_code = isc.code_id
      LEFT JOIN code_master cr ON c.consult_result_code = cr.code_id
      LEFT JOIN code_master na ON c.next_action_code = na.code_id
      LEFT JOIN User tc ON c.tc_id = tc.user_id
      WHERE ${whereClause}
      ORDER BY c.${sortColumn} ${sortOrder}
      LIMIT ? OFFSET ?
    `;

    const [countResult] = await pool.query<RowDataPacket[]>(countSql, params);
    const total = countResult[0].total;

    const [rows] = await pool.query<RowDataPacket[]>(dataSql, [...params, perPage, offset]);

    return {
      data: rows as Consult[],
      total
    };
  }

  // 상담 등록
  async create(data: ConsultCreate, userId: number): Promise<Consult> {
    // Check if student exists
    const [studentCheck] = await pool.query<RowDataPacket[]>(
      'SELECT student_id FROM student_info WHERE student_id = ? AND deleted_at IS NULL',
      [data.student_id]
    );

    if (studentCheck.length === 0) {
      throw new AppError('Student not found', 404);
    }

    const sql = `
      INSERT INTO consult (
        student_id,
        consult_type_code,
        consult_date,
        consult_duration,
        channel_code,
        inquiry_source_code,
        tc_id,
        selector_name,
        content,
        student_needs,
        consult_result_code,
        result_detail,
        next_action_code,
        next_action_detail,
        next_consult_date,
        interest_subject,
        interest_program,
        created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const [result] = await pool.query<ResultSetHeader>(sql, [
      data.student_id,
      data.consult_type_code,
      data.consult_date,
      data.consult_duration || null,
      data.channel_code || null,
      data.inquiry_source_code || null,
      data.tc_id || null,
      data.selector_name || null,
      data.content || null,
      data.student_needs || null,
      data.consult_result_code || null,
      data.result_detail || null,
      data.next_action_code || null,
      data.next_action_detail || null,
      data.next_consult_date || null,
      data.interest_subject || null,
      data.interest_program || null,
      userId
    ]);

    // 일정 캘린더에 반영 (전화상담 -> 전화상담 행, 방문상담 -> 시간대 슬롯)
    await this.syncToCalendar(result.insertId, userId);

    return this.getById(result.insertId);
  }

  // 상담 상세 조회
  async getById(consultId: number): Promise<Consult> {
    const sql = `
      SELECT
        c.consult_id,
        c.student_id,
        u.name as student_name,
        u.phone as student_phone,
        c.consult_type_code,
        ct.code_name as consult_type_name,
        DATE_FORMAT(c.consult_date, '%Y-%m-%d %H:%i:%s') as consult_date,
        c.consult_duration,
        c.channel_code,
        ch.code_name as channel_name,
        c.inquiry_source_code,
        isc.code_name as inquiry_source_name,
        c.tc_id,
        tc.name as tc_name,
        c.selector_name,
        c.content,
        c.student_needs,
        c.consult_result_code,
        cr.code_name as consult_result_name,
        c.result_detail,
        c.next_action_code,
        na.code_name as next_action_name,
        c.next_action_detail,
        DATE_FORMAT(c.next_consult_date, '%Y-%m-%d %H:%i:%s') as next_consult_date,
        c.interest_subject,
        c.interest_program,
        c.created_at,
        c.updated_at
      FROM consult c
      JOIN student_info s ON c.student_id = s.student_id
      JOIN User u ON s.student_id = u.user_id
      LEFT JOIN code_master ct ON c.consult_type_code = ct.code_id
      LEFT JOIN code_master ch ON c.channel_code = ch.code_id
      LEFT JOIN code_master isc ON c.inquiry_source_code = isc.code_id
      LEFT JOIN code_master cr ON c.consult_result_code = cr.code_id
      LEFT JOIN code_master na ON c.next_action_code = na.code_id
      LEFT JOIN User tc ON c.tc_id = tc.user_id
      WHERE c.consult_id = ? AND c.deleted_at IS NULL
    `;

    const [rows] = await pool.query<RowDataPacket[]>(sql, [consultId]);

    if (rows.length === 0) {
      throw new AppError('Consult not found', 404);
    }

    return rows[0] as Consult;
  }

  // 상담 수정
  async update(consultId: number, data: Partial<ConsultCreate>, userId: number): Promise<Consult> {
    // Check if consult exists
    const [consultCheck] = await pool.query<RowDataPacket[]>(
      'SELECT consult_id FROM consult WHERE consult_id = ? AND deleted_at IS NULL',
      [consultId]
    );

    if (consultCheck.length === 0) {
      throw new AppError('Consult not found', 404);
    }

    // ISO8601 날짜를 MySQL DATETIME 형식으로 변환하는 헬퍼 함수
    const formatDateForMySQL = (isoDate: string | undefined | null): string | null => {
      if (!isoDate) return null;
      try {
        const date = new Date(isoDate);
        return date.toISOString().slice(0, 19).replace('T', ' ');
      } catch {
        return isoDate;
      }
    };

    const updateFields: string[] = [];
    const updateValues: any[] = [];

    if (data.consult_type_code !== undefined) {
      updateFields.push('consult_type_code = ?');
      updateValues.push(data.consult_type_code);
    }
    if (data.consult_date !== undefined) {
      updateFields.push('consult_date = ?');
      updateValues.push(formatDateForMySQL(data.consult_date));
    }
    if (data.consult_duration !== undefined) {
      updateFields.push('consult_duration = ?');
      updateValues.push(data.consult_duration);
    }
    if (data.channel_code !== undefined) {
      updateFields.push('channel_code = ?');
      updateValues.push(data.channel_code);
    }
    if (data.inquiry_source_code !== undefined) {
      updateFields.push('inquiry_source_code = ?');
      updateValues.push(data.inquiry_source_code);
    }
    if (data.tc_id !== undefined) {
      updateFields.push('tc_id = ?');
      updateValues.push(data.tc_id);
    }
    if (data.selector_name !== undefined) {
      updateFields.push('selector_name = ?');
      updateValues.push(data.selector_name);
    }
    if (data.content !== undefined) {
      updateFields.push('content = ?');
      updateValues.push(data.content);
    }
    if (data.student_needs !== undefined) {
      updateFields.push('student_needs = ?');
      updateValues.push(data.student_needs);
    }
    if (data.consult_result_code !== undefined) {
      updateFields.push('consult_result_code = ?');
      updateValues.push(data.consult_result_code);
    }
    if (data.result_detail !== undefined) {
      updateFields.push('result_detail = ?');
      updateValues.push(data.result_detail);
    }
    if (data.next_action_code !== undefined) {
      updateFields.push('next_action_code = ?');
      updateValues.push(data.next_action_code);
    }
    if (data.next_action_detail !== undefined) {
      updateFields.push('next_action_detail = ?');
      updateValues.push(data.next_action_detail);
    }
    if (data.next_consult_date !== undefined) {
      updateFields.push('next_consult_date = ?');
      updateValues.push(formatDateForMySQL(data.next_consult_date));
    }
    if (data.interest_subject !== undefined) {
      updateFields.push('interest_subject = ?');
      updateValues.push(data.interest_subject);
    }
    if (data.interest_program !== undefined) {
      updateFields.push('interest_program = ?');
      updateValues.push(data.interest_program);
    }

    if (updateFields.length === 0) {
      return this.getById(consultId);
    }

    updateFields.push('updated_by = ?');
    updateValues.push(userId);
    updateFields.push('updated_at = NOW()');

    const sql = `UPDATE consult SET ${updateFields.join(', ')} WHERE consult_id = ?`;
    updateValues.push(consultId);

    await pool.query(sql, updateValues);

    // 연동된 일정도 함께 갱신
    await this.syncToCalendar(consultId, userId);

    return this.getById(consultId);
  }

  // 상담 삭제 (soft delete, 연동된 일정도 함께 삭제)
  async delete(consultId: number, userId: number): Promise<void> {
    const [consultCheck] = await pool.query<RowDataPacket[]>(
      'SELECT consult_id FROM consult WHERE consult_id = ? AND deleted_at IS NULL',
      [consultId]
    );

    if (consultCheck.length === 0) {
      throw new AppError('Consult not found', 404);
    }

    await pool.query(
      'UPDATE consult SET deleted_at = NOW(), updated_by = ? WHERE consult_id = ?',
      [userId, consultId]
    );

    // 연동된 일정도 soft delete
    await pool.query(
      'UPDATE schedule_event SET deleted_at = NOW(), updated_by = ? WHERE consult_id = ? AND deleted_at IS NULL',
      [userId, consultId]
    );
  }

  // ============================================================
  // 신규생 문의 (상담 유형 CONSULT_TYPE_INITIAL)
  // ============================================================

  /**
   * 신규생 문의 작성 화면의 학생 타입어헤드.
   *
   * kind=2(학생)를 active_flag 상관없이 찾는다. 아직 등록 전인 문의 학생은
   * active_flag=0으로 저장되므로 이 조건이 없으면 재문의 시 찾을 수 없다.
   * 화면 자동 채움에 필요한 학교/학년/성별/과목/학부모 연락처를 함께 반환한다.
   */
  async lookupInquiryStudents(search: string): Promise<InquiryStudentLookup[]> {
    const search0 = buildNamePhoneSearch(search, { name: 'u.name', phone: 'u.phone' });

    const sql = `
      SELECT
        u.user_id AS student_id,
        u.name AS student_name,
        u.phone,
        u.active_flag,
        u.grade,
        s.gender_code,
        s.school_id,
        -- student_info에는 school_name이 없다. School 조인 값만 쓴다.
        sch.school_name,
        s.subject_code,
        pp.phone AS guardian_phone
      FROM User u
      LEFT JOIN student_info s ON s.student_id = u.user_id AND s.deleted_at IS NULL
      LEFT JOIN School sch ON s.school_id = sch.school_id
      LEFT JOIN ParentPhone pp ON pp.student_id = u.user_id AND pp.seq = 1
      WHERE u.kind = 2
        AND ${search0.clause}
      ORDER BY u.active_flag DESC, u.name ASC
      LIMIT 30
    `;

    const [rows] = await pool.query<RowDataPacket[]>(sql, search0.params);
    return rows as InquiryStudentLookup[];
  }

  /**
   * 상담이 달린 학생 목록.
   *
   * 신규생 문의와 상담 관리가 같은 구조를 쓴다 — 학생을 고르면 그 학생의
   * 상담 목록이 뜨고, 거기서 고르면 상세로 간다. 두 화면은 대상만 다르다.
   *
   * 신규생 : 아직 학원생이 되지 않은 학생. active_flag=0이면서 퇴원이 아닌 쪽.
   * 기존생 : 재원(active_flag=1), 퇴원(STATUS_WITHDRAW).
   *
   * 둘 다 kind=2(학생)만 본다. 상태를 '직원'으로 바꾼 사람은 kind=7이 되어
   * 양쪽 모두에서 빠진다 — 학생이 아니므로 상담 대상도 아니다.
   *
   * active_flag=0에 신규생과 퇴원이 함께 들어가므로 플래그만으로는 가를 수
   * 없다. 퇴원은 status_code로 가른다. (퇴원 실측 700/700이 STATUS_WITHDRAW)
   */
  async getConsultStudents(
    scope: 'new' | 'existing',
    options: {
      sort?: 'recent' | 'name';
      search?: string | null;
      /** true면 상담이 한 건이라도 있는 학생만. 기본은 전원. */
      hasConsultOnly?: boolean;
      /** true면 앞으로 잡힌 상담이 있는 학생만. 가까운 계획 순으로 준다. */
      planOnly?: boolean;
      limit?: number;
    } = {}
  ): Promise<RowDataPacket[]> {
    const sort = options.sort ?? 'recent';
    // 직원은 학생이 아니므로 두 목록 어디에도 넣지 않는다. 상태를 '직원'으로
    // 바꾸면 User.kind 가 7(일반직원)로 옮겨 가므로 아래 kind=2 조건 하나로
    // 빠진다. status_code 로 가려낼 몫은 퇴원만 남는다 — 퇴원은 kind=2,
    // active_flag=0 이라 그냥 두면 신규생과 섞인다.
    // (퇴원 실측 700/700이 STATUS_WITHDRAW)
    const isFormerStudent = "COALESCE(si.status_code, '') = 'STATUS_WITHDRAW'";
    const scopeCondition =
      scope === 'new'
        ? `u.active_flag = 0 AND NOT (${isFormerStudent})`
        : `(u.active_flag = 1 OR ${isFormerStudent})`;

    const conditions = ['u.kind = 2', scopeCondition];
    const params: unknown[] = [];

    if (options.search && options.search.trim()) {
      // 이름·전화·학교로 찾는다. 기존생은 1,100명이 넘어 검색이 없으면 못 쓴다.
      const { clause, params: searchParams } = buildNamePhoneSearch(options.search, {
        name: 'u.name',
        phone: 'u.phone',
        extra: ['sch.school_name'],
      });
      conditions.push(clause);
      params.push(...searchParams);
    }

    // 집계식을 SELECT 별칭으로 ORDER BY/HAVING 하면 MariaDB 가
    // "reference to group function" 으로 거절한다. 식 자체를 반복한다.
    const lastConsultExpr =
      'MAX(CASE WHEN c.consult_date <= NOW() THEN c.consult_date END)';
    const nextPlanExpr =
      'MIN(CASE WHEN c.consult_date > NOW() THEN c.consult_date END)';

    // 상담이 없는 학생도 보여 줘야 첫 상담을 붙일 수 있다. LEFT JOIN으로 두고
    // 화면에서 '상담 없음'으로 표시한다. 최근순에서는 NULL이 뒤로 밀린다.
    const havingParts: string[] = [];
    if (options.hasConsultOnly) havingParts.push('COUNT(c.consult_id) > 0');
    if (options.planOnly) havingParts.push(`${nextPlanExpr} IS NOT NULL`);
    const having = havingParts.length ? `HAVING ${havingParts.join(' AND ')}` : '';

    // 계획 보기는 가까운 일정이 먼저 와야 한다. 지난 상담 순서는 의미가 없다.
    const orderBy = options.planOnly
      ? sort === 'name'
        ? `u.name ASC, ${nextPlanExpr} ASC`
        : `${nextPlanExpr} ASC, u.name ASC`
      : sort === 'name'
        ? `u.name ASC, ${lastConsultExpr} DESC`
        : `${lastConsultExpr} IS NULL ASC, ${lastConsultExpr} DESC, u.name ASC`;

    const sql = `
      SELECT
        u.user_id AS student_id,
        u.name AS student_name,
        u.phone,
        u.grade,
        u.active_flag,
        si.status_code,
        COALESCE(sch.school_name, '') AS school_name,
        COUNT(c.consult_id) AS consult_count,
        -- 지난 상담과 앞으로 잡힌 상담을 나눈다. 둘을 MAX로 뭉치면 미래
        -- 날짜가 '최근 상담' 자리를 차지해 지난 내역이 가려지고, 기록인지
        -- 계획인지도 구분이 안 된다.
        MAX(CASE WHEN c.consult_date <= NOW() THEN c.consult_date END) AS last_consult_date,
        MIN(CASE WHEN c.consult_date > NOW() THEN c.consult_date END) AS next_plan_date,
        -- 마지막 상담의 내용과 유형. MAX(consult_date)는 날짜만 주고 그
        -- 행의 내용은 못 주므로 따로 꺼낸다. 목록에서 '이 학생과 뭘
        -- 얘기했더라'가 보여야 학생을 고를 수 있다.
        -- content는 TEXT라 길이를 잘라 내려보낸다(목록은 두 줄만 쓴다).
        (SELECT LEFT(c2.content, 200) FROM consult c2
         WHERE c2.student_id = u.user_id AND c2.deleted_at IS NULL
           AND c2.consult_date <= NOW()
         ORDER BY c2.consult_date DESC, c2.consult_id DESC
         LIMIT 1) AS last_consult_content,
        (SELECT cm.code_name FROM consult c2
         LEFT JOIN code_master cm ON cm.code_id = c2.consult_type_code
         WHERE c2.student_id = u.user_id AND c2.deleted_at IS NULL
           AND c2.consult_date <= NOW()
         ORDER BY c2.consult_date DESC, c2.consult_id DESC
         LIMIT 1) AS last_consult_type_name,
        -- 앞으로 잡힌 상담 중 가장 가까운 것. 등록 시점에 적어 둔 '상담할
        -- 내용'이 여기 들어온다.
        (SELECT LEFT(c2.content, 200) FROM consult c2
         WHERE c2.student_id = u.user_id AND c2.deleted_at IS NULL
           AND c2.consult_date > NOW()
         ORDER BY c2.consult_date ASC, c2.consult_id ASC
         LIMIT 1) AS next_plan_content,
        (SELECT cm.code_name FROM consult c2
         LEFT JOIN code_master cm ON cm.code_id = c2.consult_type_code
         WHERE c2.student_id = u.user_id AND c2.deleted_at IS NULL
           AND c2.consult_date > NOW()
         ORDER BY c2.consult_date ASC, c2.consult_id ASC
         LIMIT 1) AS next_plan_type_name
      FROM User u
      LEFT JOIN consult c ON c.student_id = u.user_id AND c.deleted_at IS NULL
      LEFT JOIN student_info si ON si.student_id = u.user_id AND si.deleted_at IS NULL
      LEFT JOIN School sch ON sch.school_id = si.school_id
      WHERE ${conditions.join(' AND ')}
      GROUP BY u.user_id
      ${having}
      ORDER BY ${orderBy}
      LIMIT ?
    `;

    params.push(options.limit ?? 500);

    const [rows] = await pool.query<RowDataPacket[]>(sql, params);
    return rows;
  }

  /**
   * 지금까지 쓰인 선정자 이름 목록.
   *
   * 별도 테이블을 두지 않고 consult에 이미 쌓인 값을 그대로 꺼낸다.
   * 마지막으로 쓴 날짜가 최근인 순서라 자주 쓰는 이름이 위로 온다.
   * 기기마다 따로 저장하지 않으므로 직원끼리 같은 목록을 본다.
   */
  async getSelectorNames(): Promise<string[]> {
    const sql = `
      SELECT selector_name, MAX(consult_date) AS last_used
      FROM consult
      WHERE deleted_at IS NULL
        AND selector_name IS NOT NULL
        AND TRIM(selector_name) <> ''
      GROUP BY selector_name
      ORDER BY last_used DESC, selector_name ASC
      LIMIT 50
    `;

    const [rows] = await pool.query<RowDataPacket[]>(sql);
    return rows.map((row) => row.selector_name as string);
  }

  /**
   * 신규생 문의 등록.
   *
   * 기존 학생이 아니면 User(kind=2, active_flag=0)를 만들고,
   * 학부모 연락처가 있으면 User(kind=4, active_flag=0) + ParentPhone도 만든다.
   * 상담 유형은 항상 '신규생 문의'(CONSULT_TYPE_INITIAL)로 기록한다.
   */
  async createNewInquiry(
    data: NewInquiryCreate,
    userId: number
  ): Promise<NewInquiryResult> {
    const connection = await pool.getConnection();

    try {
      await connection.beginTransaction();

      const studentPhone = cleanPhone(data.student_phone);
      const guardianPhone = cleanPhone(data.guardian_phone);

      let studentId = data.student_id ?? null;
      let isNewStudent = false;

      // User.phone은 NOT NULL UNIQUE(로그인 ID)다
      if (!studentPhone) {
        throw new AppError('학생 연락처를 입력해 주세요.', 400);
      }

      if (studentId === null) {
        // 같은 번호의 User가 이미 있으면 INSERT가 중복키로 실패한다.
        // 원인을 알 수 있게 미리 막는다.
        const [dup] = await connection.query<RowDataPacket[]>(
          'SELECT u.user_id, u.name, u.kind FROM User u WHERE u.phone = ? LIMIT 1',
          [studentPhone]
        );
        if (dup.length > 0) {
          throw new AppError(
            `이미 등록된 연락처입니다 (${dup[0].name}). 학생 이름 칸에서 검색해 선택해 주세요.`,
            409
          );
        }

        // 신규 학생: 아직 등록 전이므로 active_flag=0.
        // 트리거(trg_user_student_insert)가 student_info를 자동 생성한다.
        const [userResult] = await connection.query<ResultSetHeader>(
          `INSERT INTO User (name, kind, grade, phone, user_pw_hash, active_flag, reg_dt)
           VALUES (?, 2, ?, ?, '', 0, NOW())`,
          [data.student_name, data.grade ?? null, studentPhone]
        );
        studentId = userResult.insertId;
        isNewStudent = true;
      } else {
        // 기존 학생: 화면에서 고친 이름/학년/연락처를 반영한다.
        // active_flag는 재원 상태이므로 문의 등록으로 바꾸지 않는다.
        const userFields: string[] = ['name = ?'];
        const userValues: any[] = [data.student_name];

        if (data.grade !== undefined) {
          userFields.push('grade = ?');
          userValues.push(data.grade ?? null);
        }
        // 다른 사람이 쓰는 번호로는 바꿀 수 없다 (UNIQUE). 그럴 땐 번호만 두고 넘어간다.
        const [phoneOwner] = await connection.query<RowDataPacket[]>(
          'SELECT user_id FROM User WHERE phone = ? AND user_id <> ? LIMIT 1',
          [studentPhone, studentId]
        );
        if (phoneOwner.length === 0) {
          userFields.push('phone = ?');
          userValues.push(studentPhone);
        }

        userValues.push(studentId);
        await connection.query(
          `UPDATE User SET ${userFields.join(', ')} WHERE user_id = ?`,
          userValues
        );
      }

      // student_info 보강 (트리거가 만든 레코드 또는 기존 레코드를 갱신)
      const infoFields: string[] = [];
      const infoValues: any[] = [];

      if (data.gender_code) {
        infoFields.push('gender_code = ?');
        infoValues.push(data.gender_code);
      }
      if (data.school_id) {
        infoFields.push('school_id = ?');
        infoValues.push(data.school_id);
      } else if (data.school_name) {
        // 학교 목록에 없는 학교는 이름만 저장
        infoFields.push('school_name = ?');
        infoValues.push(data.school_name);
      }
      if (data.subject_code) {
        infoFields.push('subject_code = ?');
        infoValues.push(data.subject_code);
      }
      if (userId && userId > 1) {
        infoFields.push(isNewStudent ? 'created_by = ?' : 'updated_by = ?');
        infoValues.push(userId);
      }

      if (infoFields.length > 0) {
        infoValues.push(studentId);
        await connection.query(
          `UPDATE student_info SET ${infoFields.join(', ')} WHERE student_id = ?`,
          infoValues
        );
      }

      // 학부모: 같은 번호가 이미 연결돼 있으면 다시 만들지 않는다
      let guardianCreated = false;
      if (guardianPhone) {
        const [existing] = await connection.query<RowDataPacket[]>(
          'SELECT parent_id FROM ParentPhone WHERE student_id = ? AND phone = ?',
          [studentId, guardianPhone]
        );

        if (existing.length === 0) {
          // User.phone은 UNIQUE다. 형제자매가 이미 등록돼 있으면 같은 번호의
          // 학부모 User가 존재하므로 새로 만들지 않고 그 User를 재사용한다.
          const [existingUser] = await connection.query<RowDataPacket[]>(
            'SELECT user_id FROM User WHERE phone = ? LIMIT 1',
            [guardianPhone]
          );

          let parentId: number;
          if (existingUser.length > 0) {
            parentId = existingUser[0].user_id;
          } else {
            const [parentResult] = await connection.query<ResultSetHeader>(
              `INSERT INTO User (name, kind, phone, user_pw_hash, active_flag, reg_dt)
               VALUES (?, 4, ?, '', 0, NOW())`,
              [`${data.student_name} 학부모`, guardianPhone]
            );
            parentId = parentResult.insertId;
            guardianCreated = true;
          }

          const [seqRow] = await connection.query<RowDataPacket[]>(
            'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM ParentPhone WHERE student_id = ?',
            [studentId]
          );

          await connection.query(
            `INSERT INTO ParentPhone (parent_id, student_id, phone, seq, parent_kind, reg_dt)
             VALUES (?, ?, ?, ?, 2, NOW())`,
            [parentId, studentId, guardianPhone, seqRow[0].next_seq]
          );
        }
      }

      // 상담 등록. 문의 날짜만 받으므로 시각은 00:00:00으로 저장한다.
      const [consultResult] = await connection.query<ResultSetHeader>(
        `INSERT INTO consult (
           student_id, consult_type_code, consult_date, inquiry_source_code,
           tc_id, selector_name, content, interest_subject, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          studentId,
          NEW_INQUIRY_CONSULT_TYPE_CODE,
          `${data.consult_date} 00:00:00`,
          data.inquiry_source_code || null,
          userId || null,
          data.selector_name || null,
          data.content || null,
          data.interest_subject || null,
          userId || null,
        ]
      );

      await connection.commit();

      return {
        consult_id: consultResult.insertId,
        student_id: studentId,
        student_name: data.student_name,
        is_new_student: isNewStudent,
        guardian_created: guardianCreated,
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}

export default new ConsultService();

package com.delaynomore.backend.global.time;

import java.time.LocalDate;
import java.time.ZoneId;

// 서비스의 "오늘" 판정 기준 시간대 — 한국(Asia/Seoul). 실행 환경의 기본 시간대가
// UTC여도 KST 자정~오전 9시 사이에 날짜가 하루 어긋나지 않도록 명시한다.
// AI 초안의 시작 날짜와 회고의 "오늘" 판정이 모두 이 기준 하나를 공유해야 한다.
public final class KstDates {

    public static final ZoneId KST = ZoneId.of("Asia/Seoul");

    private KstDates() {
    }

    public static LocalDate today() {
        return LocalDate.now(KST);
    }
}

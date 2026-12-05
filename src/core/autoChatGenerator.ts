/**
 * AutoChatGenerator — Combinatorial Vietnamese Xiangqi Auto-Chat Engine.
 *
 * Generates thousands of natural Vietnamese variations (opener x core x suffix)
 * across real-time game events, with configurable intensity ('low' | 'medium' | 'high'),
 * anti-spam cooldowns, and anti-repetition history.
 */

export type ChatIntensity = 'low' | 'medium' | 'high';

export type ChatEventKind =
  | 'OPENING'
  | 'BIG_CAPTURE'
  | 'OPP_BLUNDER'
  | 'CHECK_OR_MATE'
  | 'COMEBACK'
  | 'OPP_SLOW'
  | 'WIN'
  | 'LOSS'
  | 'DRAW';

interface PhraseBank {
  openers: readonly string[];
  cores: Record<ChatIntensity, readonly string[]>;
  suffixes: Record<ChatIntensity, readonly string[]>;
}

const PHRASE_BANKS: Record<ChatEventKind, PhraseBank> = {
  OPENING: {
    openers: [
      '',
      'Chào bác, ',
      'Hello bác, ',
      'Chào bạn nha, ',
      'Vào ván mới, ',
      'Làm ván vui vẻ, ',
      'Giao lưu tí nhé, ',
      'Khai cuộc nào, ',
      'Hôm nay gặp cao thủ rồi, ',
      'Chúc bác đánh hay, ',
    ],
    cores: {
      low: [
        'chúc bác ván cờ vui vẻ',
        'giao lưu nhẹ nhàng nhé',
        'mời bác ra chiêu trước',
        'ván này đánh thong thả thôi',
        'xin chỉ giáo vài đường cờ',
        'học hỏi bác ván này',
      ],
      medium: [
        'ván này đánh cởi mở cho sướng tay',
        'xem bác khai cuộc bài gì đây',
        'bố cục này quen lắm nha',
        'để xem ai cầm nhịp ván này',
        'ra quân nhanh cho nóng máy',
        'ván này hứa hẹn căng thẳng đây',
        'đánh công sát cho vui bác ơi',
        'vào trận là phải nhiệt tình',
      ],
      high: [
        'ván này em không nhường đâu nha',
        'chuẩn bị đỡ bài tủ của em nhé',
        'vào là pháo đầu mã đội luôn cho máu',
        'bác giữ kỹ con xe không mất sớm đó',
        'hôm nay tay đang thơm đánh tới bến',
        'khai cuộc này bác cẩn thận sập bẫy',
        'ra đòn phủ đầu luôn cho nóng',
        'ván này hứa hẹn có pháo hoa sớm',
      ],
    },
    suffixes: {
      low: ['', ' nhé', ' nha', ' ạ', ' :)', ' bác ơi'],
      medium: ['', ' nhé', ' nha', ' kk', ' haha', ' :D', ' bác ơi', ' luôn'],
      high: ['', ' kk', ' haha', ' =))', ' nha bác', ' đấy nhé', ' luôn cho chất', ' hehe'],
    },
  },

  BIG_CAPTURE: {
    openers: [
      '',
      'Ồ, ',
      'Chà chà, ',
      'Ấy chà, ',
      'Xin nhẹ, ',
      'Cảm ơn bác, ',
      'Ôi dào, ',
      'Hời quá, ',
      'Ngon lành, ',
      'Quá đẹp, ',
    ],
    cores: {
      low: [
        'em xin quân này nhé',
        'lời được một quân rồi',
        'bác bỏ sót quân này mất rồi',
        'ăn được quân lớn nhẹ cả người',
        'tình huống này phải ăn thôi',
        'cờ thoáng hẳn ra rồi',
      ],
      medium: [
        'cảm ơn bác tặng quà to quá',
        'quân này mà không ăn thì có lỗi với bàn cờ',
        'bác hào phóng quá cho hẳn quân chủ lực',
        'thu hoạch lớn rồi đây',
        'mất quân này hơi khó đỡ đó bác',
        'bắt sống được cây lớn sướng thật',
        'ăn xong thấy sáng cả bàn cờ',
        'bác sơ sẩy mất cây quan trọng rồi',
      ],
      high: [
        'xin nhẹ cây chủ lực mang về cất tủ',
        'bác tặng quà sớm thế em ngại quá',
        'cây này ngon như bánh chưng ngày Tết',
        'mất quân này rồi thì tính sao đây bác',
        'em không khách sáo đâu, húp trọn luôn',
        'bác thả thính hay lỡ tay thế này',
        'đánh kiểu này là em giàu to rồi',
        'quân to thế kia sao mà bỏ qua được',
      ],
    },
    suffixes: {
      low: ['', ' nhé', ' nha', ' :)', ' bác'],
      medium: ['', ' kk', ' haha', ' nha bác', ' :)', ' :D', ' luôn á', ' thật sự'],
      high: ['', ' kk', ' =))', ' haha', ' bác ơi', ' quá đã', ' hehe', ' luôn đó'],
    },
  },

  OPP_BLUNDER: {
    openers: [
      '',
      'Ủa, ',
      'Khoan đã, ',
      'Ơ kìa, ',
      'Hầy, ',
      'Ái chà, ',
      'Trời ơi, ',
      'Nước vừa rồi, ',
      'Ui da, ',
      'Chết dở, ',
    ],
    cores: {
      low: [
        'nước đó hơi bị hở rồi bác',
        'bác đi hơi vội nước vừa rồi',
        'hình như bác tính sót một nhịp',
        'nước này dễ bị phản công lắm',
        'chỗ đó hơi nguy hiểm cho bác rồi',
        'bác bỏ lỡ nhịp phòng thủ mất',
      ],
      medium: [
        'nước đó trượt tay rồi phải không bác',
        'bác mở toang trung lộ luôn rồi kìa',
        'nước vừa rồi hơi nặng tay cho bác đó',
        'bác cho em cơ hội vàng luôn',
        'hình cờ tự nhiên nghiêng hẳn rồi',
        'bác đi nước này là tự làm khó mình rồi',
        'sơ hở to đùng luôn bác ơi',
        'nước này em phải tận dụng ngay thôi',
      ],
      high: [
        'bác vừa bấm nhầm chuột phải không đấy',
        'nước này gọi là tặng không thế trận luôn',
        'bác đánh thế này là thương em quá rồi',
        'hở sườn to thế kia em đánh thẳng mặt luôn',
        'nước vừa rồi là sai lầm chí mạng rồi bác',
        'cảm ơn bác đã bật đèn xanh cho em tổng tấn công',
        'đi nước đó xong chắc bác thấy lạnh sống lưng rồi',
        'đòn phản công tới nơi rồi bác chuẩn bị nhé',
      ],
    },
    suffixes: {
      low: ['', ' ạ', ' nhé', ' bác', ' :)'],
      medium: ['', ' kk', ' nha', ' bác ơi', ' haha', ' đấy', ' thật'],
      high: ['', ' =))', ' kk', ' haha', ' hehe', ' nha bác', ' luôn á', ' khỏi đỡ'],
    },
  },

  CHECK_OR_MATE: {
    openers: [
      '',
      'Chiếu tướng, ',
      'Cẩn thận nhé, ',
      'Tới công chuyện, ',
      'Sắp xong rồi, ',
      'Báo động đỏ, ',
      'Khó thoát rồi, ',
      'Đỡ sao đây, ',
      'Vào thế sát rồi, ',
      'Đòn kết liễu, ',
    ],
    cores: {
      low: [
        'chiếu tướng bác ơi',
        'thế cờ này hơi bí cho tướng bác rồi',
        'cẩn thận sát cục nhé bác',
        'hình như không còn nhiều đường đỡ',
        'tướng bác hơi bị kẹt rồi',
        'nước chiếu này khá căng đấy',
      ],
      medium: [
        'cung tướng bác đang báo động rồi kia',
        'quả sát cục này nhìn đẹp mắt quá',
        'bác xem còn đường nào thoát không',
        'khóa chặt đường về của tướng luôn rồi',
        'ép vào góc thế này khó gỡ lắm',
        'liên hoàn chiếu tới nơi rồi bác ơi',
        'hình cờ này sắp hạ màn rồi',
        'sát chiêu đã giăng sẵn rồi nha',
      ],
      high: [
        'bác chuẩn bị ký biên bản nhận thua đi là vừa',
        'đòn sát cục này đỡ bằng niềm tin luôn',
        'tướng bác hết chỗ trốn rồi nha',
        'đóng hòm luôn ván này cho gọn',
        'quả chiếu này đẹp như sách giáo khoa',
        'chạy đâu cho thoát khỏi lưới trời này',
        'một hai nước nữa là hết cờ rồi bác ơi',
        'kết thúc gọn gàng không cần nói nhiều',
      ],
    },
    suffixes: {
      low: ['', ' nhé', ' nha', ' ạ', ' :)'],
      medium: ['', ' kk', ' haha', ' bác ơi', ' nhé', ' nha', ' luôn'],
      high: ['', ' =))', ' kk', ' haha', ' hehe', ' gg sớm', ' nhé bác', ' đỉnh cao'],
    },
  },

  COMEBACK: {
    openers: [
      '',
      'Úi chà, ',
      'Suýt nữa thì toang, ',
      'Còn thở là còn gỡ, ',
      'Lật kèo rồi, ',
      'Hú hồn, ',
      'Thở phào, ',
      'Đảo chiều rồi, ',
      'May quá, ',
      'Không ngờ luôn, ',
    ],
    cores: {
      low: [
        'tưởng thua rồi mà lại gỡ được',
        'thế trận xoay chuyển nhanh quá',
        'may mà phòng thủ kịp lúc',
        'ván này đúng là nhiều bất ngờ',
        'cuối cùng cũng lật lại được thế cờ',
        'chút nữa là em không đỡ nổi bác',
      ],
      medium: [
        'bác dẫn trước sâu thế mà vẫn để em lật kèo',
        'cờ tàn đúng là chưa hết chưa biết ai thắng',
        'lật ngược tình thế sướng rơn người',
        'tưởng đi bán muối rồi ai ngờ sống dậy',
        'bác chủ quan một chút là đổi chiều ngay',
        'màn quay xe này hơi gắt đó bác',
        'cảm giác lội ngược dòng phê thật sự',
        'từ cõi chết trở về luôn rồi',
      ],
      high: [
        'pha quay xe khét lẹt cháy đường luôn bác ơi',
        'bác tưởng ăn chắc rồi đúng không, ai ngờ đâu',
        'cờ chưa tàn thì đừng vội cười nhé bác',
        'lật kèo kiểu này chắc bác cay lắm đây',
        'bác đánh rơi chiến thắng ngay trước cửa rồi',
        'màn lội ngược dòng đi vào lịch sử luôn',
        'suýt thua mà cuối cùng lại đè ngược mới đã',
        'đúng chuẩn còn nước còn tát, lật bàn luôn',
      ],
    },
    suffixes: {
      low: ['', ' ạ', ' nhé', ' :)', ' bác ơi'],
      medium: ['', ' kk', ' haha', ' :D', ' nha', ' thật sự', ' luôn'],
      high: ['', ' =))', ' kk', ' haha', ' hehe', ' bác ơi', ' quá cháy', ' luôn á'],
    },
  },

  OPP_SLOW: {
    openers: [
      '',
      'Bác ơi, ',
      'Alo alo, ',
      'Ơ kìa, ',
      'Khoan, ',
      'Hơi lâu rồi đó, ',
      'Tranh thủ đi thôi, ',
      'Ê bác, ',
      'Bình tĩnh nào, ',
      'Đang tính sâu thế, ',
    ],
    cores: {
      low: [
        'nước này khó nghĩ quá hả bác',
        'bác tính kỹ quá nha',
        'em đợi bác được, cứ suy nghĩ thoải mái',
        'hình cờ này đúng là cần tính lâu chút',
        'bác sắp hết giờ chưa đấy',
        'đến lượt bác rồi nha',
      ],
      medium: [
        'bác tính luôn cả 10 nước sau hả',
        'bác đi pha ấm trà rồi quay lại hả',
        'nghĩ lâu thế này chắc sắp tung tuyệt chiêu rồi',
        'nhanh tay tí bác ơi không lại cạn giờ',
        'bác tính kỹ quá làm em hồi hộp theo',
        'đang soi kỹ lắm phải không bác',
        'tới lượt bác lâu rồi kìa',
        'nghĩ lâu quá em sắp ngủ gật mất rồi',
      ],
      high: [
        'bác đang đi hỏi cứu trợ ở đâu thế',
        'nghĩ nữa là hết đồng hồ luôn đó bác ơi',
        'có mỗi nước cờ mà bác suy tư như triết gia vậy',
        'bác cứ tính đi, em ngồi uống trà chờ cũng được',
        'đánh nhanh cho nóng tay chứ bác, đừng câu giờ nha',
        'tính sâu thế này chắc định lật bàn luôn hả',
        'bác bấm nhầm nút ngủ đông rồi à',
        'lẹ lẹ bác ơi em còn nhiều ván lắm',
      ],
    },
    suffixes: {
      low: ['', ' nhé', ' nha', ' :)', ' ạ'],
      medium: ['', ' kk', ' haha', ' :)', ' nha bác', ' ơi'],
      high: ['', ' =))', ' kk', ' haha', ' hehe', ' lẹ lên bác', ' đấy nhé'],
    },
  },

  WIN: {
    openers: [
      '',
      'GG bác, ',
      'Cảm ơn bác, ',
      'Hay quá, ',
      'Ván cờ rất hay, ',
      'Tuyệt vời, ',
      'Hẹn gặp lại, ',
      'Đánh sướng tay thật, ',
    ],
    cores: {
      low: [
        'cảm ơn bác về ván cờ hay',
        'ván này em may mắn hơn chút thôi',
        'bác đánh rất tốt, hẹn tái đấu nhé',
        'giao lưu rất vui ạ',
        'cảm ơn bác đã chỉ giáo',
      ],
      medium: [
        'ván này đánh căng nhưng vui thật sự',
        'em xin phép nhận chiến thắng ván này nhé',
        'làm thêm ván nữa không bác ơi',
        'cảm ơn bác, ván cờ rất mãn nhãn',
        'ván này công thủ đều hay quá',
        'hôm nay tay em hơi đỏ một chút',
      ],
      high: [
        'em xin nhẹ ván này nhé, bác phục thù không',
        'chiến thắng gọn gàng sạch đẹp luôn',
        'làm ván tái đấu ngay không bác ơi',
        'ván này em khóa chặt từ đầu tới cuối rồi',
        'gg dễ thở quá, hẹn bác ván sau căng hơn nhé',
        'hôm nay phong độ đang lên cao quá',
      ],
    },
    suffixes: {
      low: ['', ' ạ', ' nhé', ' :)', ' bác'],
      medium: ['', ' kk', ' haha', ' nha bác', ' :D', ' nhé'],
      high: ['', ' kk', ' =))', ' haha', ' hehe', ' nha bác', ' gg'],
    },
  },

  LOSS: {
    openers: [
      '',
      'GG bác, ',
      'Bái phục, ',
      'Cao thủ quá, ',
      'Chịu thua rồi, ',
      'Hay quá bác ơi, ',
      'Đỉnh thật, ',
      'Tiếc quá, ',
    ],
    cores: {
      low: [
        'bác đánh hay quá em không đỡ nổi',
        'chúc mừng bác thắng xứng đáng',
        'ván này em sơ suất nhiều quá',
        'bác cờ cao thật, xin bái phục',
        'học hỏi được nhiều từ bác',
      ],
      medium: [
        'bác ra đòn gắt quá em đỡ không kịp',
        'ván này bác đánh chuẩn thật sự',
        'cho em xin ván phục thù nhé bác',
        'thua tâm phục khẩu phục luôn',
        'bác xử lý tàn cuộc khéo quá',
      ],
      high: [
        'ván này em nhường bác thôi, ván sau em đánh thật đó',
        'bác ăn may đúng một nhịp thôi nha, tái đấu ngay đi',
        'thua keo này bày keo khác, làm lại ván nữa bác ơi',
        'bác đánh gắt phết đấy, để ván sau em trả lễ',
        'ván này tay hơi lạnh, ván sau không có cửa đâu nha',
      ],
    },
    suffixes: {
      low: ['', ' ạ', ' nhé', ' :)'],
      medium: ['', ' kk', ' haha', ' nha bác', ' :)'],
      high: ['', ' kk', ' haha', ' =))', ' nha bác', ' hehe'],
    },
  },

  DRAW: {
    openers: [
      '',
      'Hòa rồi, ',
      'Cân tài cân sức, ',
      'Kỳ phùng địch thủ, ',
      'Bất phân thắng bại, ',
      'Ván cờ hay quá, ',
    ],
    cores: {
      low: [
        'hai bên đánh ngang ngửa quá',
        'hòa cờ là kết quả hợp lý rồi bác',
        'ván này cả hai đều thủ chắc',
        'cảm ơn bác về ván cờ căng thẳng',
      ],
      medium: [
        'đánh mãi không ai chịu nhường ai luôn',
        'ván này ngang tài ngang sức thật',
        'làm thêm ván quyết định thắng thua không bác',
        'hai bên tính sát quá nên hòa luôn',
      ],
      high: [
        'bác thủ dẻo như kẹo kéo thế này làm sao em ăn được',
        'hòa thế này chưa đã đâu, làm thêm ván phân thắng bại đi bác',
        'suýt nữa là em thịt được bác rồi đấy nhé',
        'cờ bác cũng cứng cựa phết, tái đấu tiếp nào',
      ],
    },
    suffixes: {
      low: ['', ' nhé', ' ạ', ' :)'],
      medium: ['', ' kk', ' haha', ' nha bác', ' :D'],
      high: ['', ' kk', ' =))', ' haha', ' nha bác', ' hehe'],
    },
  },
};

const COOLDOWN_BY_INTENSITY_MS: Record<ChatIntensity, number> = {
  low: 35000,
  medium: 18000,
  high: 9000,
};

const TRIGGER_PROB_BY_INTENSITY: Record<ChatIntensity, Record<ChatEventKind, number>> = {
  low: {
    OPENING: 0.40,
    BIG_CAPTURE: 0.35,
    OPP_BLUNDER: 0.30,
    CHECK_OR_MATE: 0.55,
    COMEBACK: 0.55,
    OPP_SLOW: 0.25,
    WIN: 0.70,
    LOSS: 0.65,
    DRAW: 0.60,
  },
  medium: {
    OPENING: 0.65,
    BIG_CAPTURE: 0.60,
    OPP_BLUNDER: 0.65,
    CHECK_OR_MATE: 0.80,
    COMEBACK: 0.80,
    OPP_SLOW: 0.55,
    WIN: 0.85,
    LOSS: 0.80,
    DRAW: 0.75,
  },
  high: {
    OPENING: 0.85,
    BIG_CAPTURE: 0.85,
    OPP_BLUNDER: 0.90,
    CHECK_OR_MATE: 0.95,
    COMEBACK: 0.95,
    OPP_SLOW: 0.80,
    WIN: 0.95,
    LOSS: 0.90,
    DRAW: 0.85,
  },
};

export type CustomChatMilestone = 'AFTER_MOVE_4' | 'MIDGAME' | 'GAME_END';

export const CUSTOM_CHAT_MILESTONE_PLY = {
  AFTER_MOVE_4: 8, // After 4 full moves (8 plies)
  MIDGAME: 20, // Middle game (10 full moves = 20 plies)
} as const;

export function parseCustomChatPresets(rawText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

export function detectCustomChatMilestoneForPly(ply: number): CustomChatMilestone | null {
  if (ply >= CUSTOM_CHAT_MILESTONE_PLY.MIDGAME) return 'MIDGAME';
  if (ply >= CUSTOM_CHAT_MILESTONE_PLY.AFTER_MOVE_4) return 'AFTER_MOVE_4';
  return null;
}

function pickRandom<T>(arr: readonly T[], rng: () => number): T {
  const idx = Math.floor(rng() * arr.length) % arr.length;
  return arr[idx];
}

function shuffleInPlace<T>(arr: T[], rng: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1)) % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

export class AutoChatGenerator {
  private lastChatAtMs = 0;
  private readonly recentMessages: string[] = [];
  private readonly maxRecentHistory = 24;
  private slowReminderSentForTurn = false;
  private openingSentForMatch = false;

  private customPresets: string[] = [];
  private customBag: string[] = [];
  private lastCustomMessage: string | null = null;
  private customCooldownMs: number | null = null;
  private readonly sentMilestonesInMatch = new Set<CustomChatMilestone>();

  public setCustomPresets(presets: string[] | string): void {
    const next = Array.isArray(presets)
      ? parseCustomChatPresets(presets.join('\n'))
      : parseCustomChatPresets(presets);
    const same =
      next.length === this.customPresets.length &&
      next.every((line, idx) => line === this.customPresets[idx]);
    if (same) return;
    this.customPresets = next;
    this.customBag = [];
  }

  public getCustomPresets(): string[] {
    return [...this.customPresets];
  }

  public hasCustomPresets(): boolean {
    return this.customPresets.length > 0;
  }

  public setCustomCooldownMs(ms: number | null): void {
    if (ms === null || !Number.isFinite(ms)) {
      this.customCooldownMs = null;
      return;
    }
    this.customCooldownMs = Math.max(1000, Math.min(300_000, Math.round(ms)));
  }

  public getEffectiveCooldownMs(intensity: ChatIntensity): number {
    return this.customCooldownMs ?? COOLDOWN_BY_INTENSITY_MS[intensity];
  }

  public resetForNewMatch(): void {
    this.slowReminderSentForTurn = false;
    this.openingSentForMatch = false;
    this.sentMilestonesInMatch.clear();
  }

  public onTurnChanged(): void {
    this.slowReminderSentForTurn = false;
  }

  /**
   * Computes total combinatorial variation count across all events & intensities.
   */
  public static countTotalCombinations(): number {
    let total = 0;
    for (const bank of Object.values(PHRASE_BANKS)) {
      for (const lvl of ['low', 'medium', 'high'] as const) {
        total += bank.openers.length * bank.cores[lvl].length * bank.suffixes[lvl].length;
      }
    }
    return total;
  }

  public isCoolingDown(intensity: ChatIntensity, nowMs = Date.now()): boolean {
    return nowMs - this.lastChatAtMs < this.getEffectiveCooldownMs(intensity);
  }

  /**
   * Picks a random message from customPresets without repeating until the full set is exhausted,
   * and avoids back-to-back repeats across reshuffle boundaries.
   */
  public pickNextCustomPreset(rng: () => number = Math.random): string | null {
    if (this.customPresets.length === 0) return null;
    if (this.customPresets.length === 1) {
      this.lastCustomMessage = this.customPresets[0];
      return this.customPresets[0];
    }

    if (this.customBag.length === 0) {
      this.customBag = shuffleInPlace([...this.customPresets], rng);
      if (
        this.lastCustomMessage !== null &&
        this.customBag.length > 1 &&
        this.customBag[this.customBag.length - 1] === this.lastCustomMessage
      ) {
        const tmp = this.customBag[0];
        this.customBag[0] = this.customBag[this.customBag.length - 1];
        this.customBag[this.customBag.length - 1] = tmp;
      }
    }

    const picked = this.customBag.pop() ?? null;
    if (picked !== null) {
      this.lastCustomMessage = picked;
    }
    return picked;
  }

  /**
   * Generates a non-repeating custom preset chat message for fixed match milestones:
   *  - AFTER_MOVE_4 (ply >= 8)
   *  - MIDGAME (ply >= 20)
   *  - GAME_END
   */
  public maybeGenerateForMilestone(
    milestone: CustomChatMilestone,
    intensity: ChatIntensity,
    options: {
      force?: boolean;
      nowMs?: number;
      rng?: () => number;
    } = {}
  ): string | null {
    if (this.customPresets.length === 0) return null;
    const nowMs = options.nowMs ?? Date.now();
    const rng = options.rng ?? Math.random;

    if (!options.force && this.sentMilestonesInMatch.has(milestone)) {
      return null;
    }

    if (!options.force && this.lastChatAtMs > 0 && this.isCoolingDown(intensity, nowMs)) {
      return null;
    }

    const msg = this.pickNextCustomPreset(rng);
    if (!msg) return null;

    this.sentMilestonesInMatch.add(milestone);
    this.lastChatAtMs = nowMs;
    return msg;
  }

  /**
   * Generates a unique natural Vietnamese chat message if cooldown & trigger rules allow.
   * Returns null if suppressed by cooldown, spectator state, or probability gate.
   */
  public maybeGenerate(
    event: ChatEventKind,
    intensity: ChatIntensity,
    options: {
      force?: boolean;
      nowMs?: number;
      rng?: () => number;
    } = {}
  ): string | null {
    const nowMs = options.nowMs ?? Date.now();
    const rng = options.rng ?? Math.random;

    if (event === 'OPENING' && this.openingSentForMatch && !options.force) {
      return null;
    }
    if (event === 'OPP_SLOW' && this.slowReminderSentForTurn && !options.force) {
      return null;
    }

    const isEndEvent = event === 'WIN' || event === 'LOSS' || event === 'DRAW';
    if (!options.force && !isEndEvent && this.isCoolingDown(intensity, nowMs)) {
      return null;
    }

    const prob = TRIGGER_PROB_BY_INTENSITY[intensity][event];
    if (!options.force && rng() > prob) {
      return null;
    }

    const msg = this.composeUnique(event, intensity, rng);
    if (!msg) return null;

    this.lastChatAtMs = nowMs;
    if (event === 'OPENING') this.openingSentForMatch = true;
    if (event === 'OPP_SLOW') this.slowReminderSentForTurn = true;

    this.recentMessages.push(msg);
    if (this.recentMessages.length > this.maxRecentHistory) {
      this.recentMessages.shift();
    }
    return msg;
  }

  public composeUnique(
    event: ChatEventKind,
    intensity: ChatIntensity,
    rng: () => number = Math.random
  ): string {
    const bank = PHRASE_BANKS[event];
    for (let attempt = 0; attempt < 12; attempt++) {
      const opener = pickRandom(bank.openers, rng);
      const core = pickRandom(bank.cores[intensity], rng);
      const suffix = pickRandom(bank.suffixes[intensity], rng);
      let combined = `${opener}${core}${suffix}`.replace(/\s+/g, ' ').trim();
      if (combined.length > 0) {
        combined = combined.charAt(0).toUpperCase() + combined.slice(1);
      }
      if (!this.recentMessages.includes(combined)) {
        return combined;
      }
    }
    const core = pickRandom(bank.cores[intensity], rng);
    return core.charAt(0).toUpperCase() + core.slice(1);
  }
}

/*
 * YuanU 统一服务价格配置（浏览器与服务端共用单一来源）
 * 修改价格只改此文件；验收脚本会扫描全站旧价格与一致性。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.YUANU_PRICING = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  var TIERS = [
    {
      sku: 'service_full_day',
      orderType: 'full_service',
      price: 999,
      priceLabel: 'USD 999',
      nameEn: 'Full-Day On-Site Companion',
      nameZh: '全天陪诊',
      daysEn: 'One full day',
      daysZh: '1 天（约 6-8 小时）',
      carEn: 'Not included',
      carZh: '不含就诊用车',
      airportEn: 'Not included',
      airportZh: '不含机场接送'
    },
    {
      sku: 'service_half_day',
      orderType: 'full_service',
      price: 499,
      priceLabel: 'USD 499',
      nameEn: 'Half-Day On-Site Companion',
      nameZh: '半天陪诊',
      daysEn: 'One half day (approx. 3-4 hours)',
      daysZh: '半天（约 3-4 小时）',
      carEn: 'Not included',
      carZh: '不含就诊用车',
      airportEn: 'Not included',
      airportZh: '不含机场接送'
    },
    {
      sku: 'service_preop_checkday',
      orderType: 'full_service',
      price: 1499,
      priceLabel: 'USD 1,499',
      nameEn: 'Pre-procedure Half Day + Examination-Day Full Day',
      nameZh: '术前半天 + 检查日全天',
      daysEn: 'Half day before the procedure + one full day on the examination day',
      daysZh: '术前半天 + 检查日全天',
      carEn: 'Included on the examination day',
      carZh: '含检查日就诊用车',
      airportEn: 'Launch arrangement: one airport pick-up or drop-off (subject to written confirmation)',
      airportZh: '前期安排：含接机或送机一次（以下单确认单为准）'
    },
    {
      sku: 'service_two_5day',
      orderType: 'full_service',
      price: 1999,
      priceLabel: 'USD 1,999',
      nameEn: '2.5-Day Companion Plan',
      nameZh: '2.5 天陪诊',
      daysEn: '2.5 days in total',
      daysZh: '共 2.5 天',
      carEn: 'Included for 2 examination days',
      carZh: '含 2 天就诊用车',
      airportEn: 'Launch arrangement: one airport pick-up and one airport drop-off (subject to written confirmation)',
      airportZh: '前期安排：含接机、送机各一次（以下单确认单为准）'
    },
    {
      sku: 'service_premium',
      orderType: 'full_service',
      price: 3299,
      priceLabel: 'USD 3,299+',
      nameEn: 'Premium Companion Plan',
      nameZh: '全程陪同计划',
      daysEn: 'Up to 3 days',
      daysZh: '最多 3 天',
      carEn: 'Included for up to 3 examination days',
      carZh: '含最多 3 天就诊用车',
      airportEn: 'Included: one airport pick-up and one airport drop-off',
      airportZh: '含接机、送机各一次'
    }
  ];

  var ASSESSMENT = {
    sku: 'pre_assessment_249',
    orderType: 'assessment',
    price: 249,
    priceLabel: 'USD 249',
    nameEn: 'Pre-assessment & Hospital Acceptance Coordination',
    nameZh: '前置评估与医院接收协调',
    descEn:
      'Hospital/doctor liaison, document pre-review and hospital acceptance confirmation. This is a service fee for YuanU\u2019s pre-assessment coordination, not a hospital medical fee.',
    descZh:
      '医院/医生对接、资料预审、医院接收确认。这是远游前置评估服务费，不是医院医疗费，不含现场陪诊、就诊用车或机场接送，不保证医院接收或治疗结果。后续购买正式套餐时，$249 可全额抵扣一次，仅支付对应尾款。抵扣不得提现、重复用于多笔订单或转让他人。'
  };

  // 正式套餐对应的尾款价（标价 - 249 抵扣）与订单类型 balance
  function withBalance(t) {
    return {
      sku: t.sku,
      orderType: 'balance',
      price: t.price,
      balancePrice: t.price - 249,
      balanceLabel: 'USD ' + formatUSD(t.price - 249) + (t.price === 3299 ? ' (from)' : ''),
      priceLabel: t.priceLabel,
      nameEn: t.nameEn,
      nameZh: t.nameZh
    };
  }

  function formatUSD(n) {
    return n.toLocaleString('en-US');
  }

  // 法律文件当前版本（与各法律页面 "Last updated" 保持一致；预约同意记录引用该版本）
  var LEGAL = {
    termsVersion: '2026-07-14',
    privacyVersion: '2026-07-14'
  };

  return {
    currency: 'USD',
    legal: LEGAL,
    assessment: ASSESSMENT,
    tiers: TIERS, // 展示顺序：全价卡按 $1,499 起居中常用，供页面自行排序
    balanceOf: function (sku) {
      var t = null;
      TIERS.forEach(function (x) { if (x.sku === sku) t = x; });
      return t ? withBalance(t) : null;
    },
    tierBySku: function (sku) {
      var t = null;
      TIERS.forEach(function (x) { if (x.sku === sku) t = x; });
      return t;
    },
    allowedSkus: function () {
      return ['pre_assessment_249'].concat(TIERS.map(function (t) { return t.sku; }));
    },
    formatUSD: formatUSD
  };
});
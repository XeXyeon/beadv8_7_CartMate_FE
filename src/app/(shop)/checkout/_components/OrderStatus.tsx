'use client';

import { useState } from 'react';
import Link from 'next/link';
import { keepPreviousData, useIsFetching, useQueryClient } from '@tanstack/react-query';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Heading } from '@astryxdesign/core/Heading';
import type { OrderDetailItemResponse, OrderDetailResponse } from '@/api/generated/model';
import { getGetMyCouponsQueryKey } from '@/api/generated/coupon-controller/coupon-controller';
import {
    getGetDetailOrderQueryKey,
    getGetMyListOrderQueryKey,
    getGetOrderCouponOptionsQueryKey,
    getPreviewQueryKey,
    useGetDetailOrder,
    usePayOrder,
    usePreview,
} from '@/api/generated/order-controller/order-controller';
import { getGetByOrderQueryKey, useGetByOrder } from '@/api/generated/payment-controller/payment-controller';
import {
    getGetMyWalletQueryKey,
    getGetMyWalletTransactionsQueryKey,
    useGetMyWallet,
} from '@/api/generated/wallet-controller/wallet-controller';
import { errorMessage } from '@/api/http';
import Icon from '@/components/ui/Icon';
import { ORDER_CANCEL_MESSAGE } from '@/lib/cancelReason';
import { requestCartSync } from '@/lib/cartSync';
import { formatDateTime } from '@/lib/format';
import { ROUTES } from '@/lib/routes';
import { formatPrice } from '@/lib/salesPost';
import CouponSelect from './CouponSelect';
import Notice from './Notice';
import WalletPaymentSummary, { payErrorMessage } from './WalletPaymentSummary';

// 접수된 주문(?order=주문id)을 상태별로 보여 준다. 결제 대기면 예치금 결제, 결제 완료면 결제 결과 화면이 된다.
// 결과 화면을 따로 두지 않고 주문 상태로 나누므로 새로고침·뒤로 가기를 해도 지금 상태가 그대로 보인다.
export default function OrderStatus({ orderId }: { orderId: number }) {
    const query = useGetDetailOrder(orderId);
    const order = query.data?.data;

    if (query.isPending) return <div className="h-64 bg-surface-container-low animate-pulse" aria-hidden />;
    if (!order) return <Notice message={errorMessage(query.error, '주문 정보를 불러오지 못했습니다.')} />;

    if (order.status === 'PAID') return <OrderPaid order={order} />;
    if (order.status === 'CANCELED') return <OrderCanceled order={order} />;
    return <OrderPayment orderId={orderId} order={order} />;
}

function OrderPayment({ orderId, order }: { orderId: number; order: OrderDetailResponse }) {
    const queryClient = useQueryClient();
    // 고른 쿠폰(회원 쿠폰 ID). 결제할 때 함께 보내고, 미리보기도 이 쿠폰을 반영해 받는다.
    const [couponId, setCouponId] = useState<number | null>(null);
    // 잔액은 다른 탭에서 바뀔 수 있어 화면에 들어올 때마다 새로 받는다.
    // 쿠폰을 바꾸는 동안 금액이 비지 않도록 직전 미리보기를 잠깐 보여 준다.
    const preview = usePreview(orderId, couponId === null ? undefined : { memberCouponId: couponId }, {
        query: { staleTime: 0, placeholderData: keepPreviousData },
    });
    const info = preview.data?.data;
    const discount = info?.discountAmount ?? 0;

    const refreshOrder = () =>
        Promise.all([
            queryClient.invalidateQueries({ queryKey: getGetDetailOrderQueryKey(orderId) }),
            queryClient.invalidateQueries({ queryKey: getPreviewQueryKey(orderId) }),
            queryClient.invalidateQueries({ queryKey: getGetOrderCouponOptionsQueryKey(orderId) }),
        ]);

    const pay = usePayOrder({
        mutation: {
            onSuccess: () => {
                // 결제되면 BE가 예치금을 차감하고, 결제 이벤트를 받은 뒤에 주문한 상품을 장바구니에서 지운다.
                // 장바구니는 지금 다시 받으면 지우기 전 값이 오므로 헤더가 바뀔 때까지 확인하게 하고, 나머지는 바로 갱신한다.
                requestCartSync(queryClient, (order.items ?? []).flatMap((item) => item.inventoryId ?? []));
                for (const queryKey of [
                    getGetMyWalletQueryKey(),
                    getGetMyWalletTransactionsQueryKey(),
                    getGetMyListOrderQueryKey(),
                    getGetByOrderQueryKey(orderId),
                    getGetMyCouponsQueryKey(),
                ]) {
                    void queryClient.invalidateQueries({ queryKey });
                }
                // 주문 상태가 PAID로 바뀌면 이 화면이 결제 결과 화면으로 바뀐다. 결제가 끝난 주문의 미리보기는 다시 받을 필요가 없어 지운다.
                queryClient.removeQueries({ queryKey: getPreviewQueryKey(orderId) });
                void queryClient.invalidateQueries({ queryKey: getGetDetailOrderQueryKey(orderId) });
            },
            // 잔액 부족·기한 만료 등은 화면에 보인 값이 바뀐 것이므로 주문·예치금을 다시 받아 맞춘다.
            onError: () => {
                void queryClient.invalidateQueries({ queryKey: getGetMyWalletQueryKey() });
                void refreshOrder();
            },
        },
    });

    const busy = pay.isPending || pay.isSuccess;
    // 결제는 성공했는데 주문을 다시 받아도 아직 결제 완료로 보이지 않는 경우(재조회 실패 등) 버튼이 멈춰 보이지 않게 안내한다.
    const detailFetching = useIsFetching({ queryKey: getGetDetailOrderQueryKey(orderId) }) > 0;
    const paidButNotShown = pay.isSuccess && !detailFetching;
    // 잔액 충분 여부는 안내(WalletPaymentSummary)와 같은 기준으로 판단한다.
    // 쿠폰을 바꾸는 중(직전 미리보기를 보여 주는 중)이거나 고른 쿠폰의 미리보기가 실패했으면 결제하지 않는다.
    const previewMatches = !preview.isPlaceholderData && !preview.isError && (info?.memberCouponId ?? null) === couponId;
    const canPay = previewMatches && info?.payable === true && (info.walletBalance ?? 0) >= (info.amount ?? 0) && !busy;

    return (
        <StatusCard>
            <StatusHeading icon="check_circle" title="주문이 접수되었습니다" />
            <OrderSummary order={order}>
                <dt className="text-secondary">결제 기한</dt>
                <dd className="text-on-surface">{formatDateTime(order.paymentDeadlineAt)} 까지</dd>
            </OrderSummary>

            <CouponSelect orderId={orderId} selected={couponId} onChange={setCouponId} disabled={busy} />

            <section className="border border-outline-variant p-space-md flex flex-col gap-space-sm" aria-label="예치금 결제">
                <h3 className="font-label-md text-label-md text-primary font-bold">예치금 결제</h3>
                {preview.isPending ? (
                    <div className="h-20 bg-surface-container-low animate-pulse" aria-hidden />
                ) : preview.isError && couponId !== null ? (
                    // 고른 쿠폰을 그 사이 쓸 수 없게 된 경우(다른 주문에 사용, 기간 만료 등)
                    <div className="flex items-center justify-between gap-space-sm font-body-sm text-body-sm" role="alert">
                        <span className="text-error">{errorMessage(preview.error, '이 쿠폰은 쓸 수 없습니다.')}</span>
                        <Button label="쿠폰 빼기" size="sm" variant="secondary" onClick={() => setCouponId(null)} />
                    </div>
                ) : !info ? (
                    <div className="flex items-center justify-between gap-space-sm font-body-sm text-body-sm">
                        <span className="text-error">{errorMessage(preview.error, '결제 정보를 불러오지 못했습니다.')}</span>
                        <Button label="다시 시도" size="sm" variant="secondary" onClick={() => void preview.refetch()} />
                    </div>
                ) : (
                    <div className={preview.isPlaceholderData ? 'opacity-50 transition-opacity' : 'transition-opacity'}>
                        {discount > 0 && (
                            <dl className="grid grid-cols-[1fr_auto] gap-y-space-xs font-body-sm text-body-sm mb-space-xs">
                                <dt className="text-on-surface-variant">주문 금액</dt>
                                <dd className="text-on-surface text-right">{formatPrice(info.orderAmount ?? 0)}</dd>
                                <dt className="text-on-surface-variant">쿠폰 할인</dt>
                                <dd className="text-primary font-semibold text-right">-{formatPrice(discount)}</dd>
                            </dl>
                        )}
                        <WalletPaymentSummary amount={info.amount ?? 0} walletBalance={info.walletBalance ?? 0} payable={info.payable === true} />
                    </div>
                )}
            </section>

            {pay.isError && (
                <p className="font-body-sm text-body-sm text-error" role="alert">
                    {payErrorMessage(pay.error)}
                </p>
            )}
            {paidButNotShown && (
                <div className="flex items-center justify-between gap-space-sm p-space-xs bg-surface-container font-body-sm text-body-sm" role="status">
                    <span>결제가 완료되었습니다. 결제 결과를 불러오지 못했습니다.</span>
                    <Button
                        label="다시 확인"
                        size="sm"
                        variant="secondary"
                        onClick={() => void queryClient.invalidateQueries({ queryKey: getGetDetailOrderQueryKey(orderId) })}
                    />
                </div>
            )}
            {info?.payable !== false && <p className="font-body-sm text-body-sm text-secondary">결제 기한이 지나면 주문은 자동으로 취소됩니다.</p>}
            <div className="flex flex-col sm:flex-row gap-space-sm">
                <Button
                    label={pay.isSuccess ? '결제 완료' : busy ? '결제 중...' : `${formatPrice(info?.amount ?? order.totalAmount ?? 0)} 예치금으로 결제하기`}
                    className="flex-1"
                    size="lg"
                    variant="primary"
                    isLoading={pay.isPending}
                    isDisabled={!canPay}
                    onClick={() => {
                        if (canPay) pay.mutate({ orderId, data: couponId === null ? undefined : { memberCouponId: couponId } });
                    }}
                />
                <ContinueShopping />
            </div>
        </StatusCard>
    );
}

function OrderPaid({ order }: { order: OrderDetailResponse }) {
    const wallet = useGetMyWallet();
    // 지금 잔액이다(이 주문의 결제 직후 잔액이 아님). 재조회 중에는 결제 전 값이 잠깐 보일 수 있어 숨긴다.
    const balance = wallet.isFetching ? undefined : wallet.data?.data?.balance;
    // 주문 상세에는 할인 금액이 없어(BE:ISS-42) 결제 서버가 실제로 받은 금액으로 쿠폰 할인 · 결제 금액을 보인다.
    const payment = useGetByOrder(order.id ?? 0, { query: { enabled: order.id !== undefined } });
    const paidAmount = payment.data?.data?.amount;
    // 미리보기의 주문 금액(orderAmount)과 주문 상세의 totalAmount는 같은 값(BE OrderPaymentInfo.amount)이다.
    const discount = paidAmount === undefined ? 0 : (order.totalAmount ?? 0) - paidAmount;

    return (
        <StatusCard>
            <StatusHeading icon="task_alt" title="결제가 완료되었습니다" />
            <OrderSummary order={order}>
                {paidAmount !== undefined && (
                    <>
                        {discount > 0 && (
                            <>
                                <dt className="text-secondary">쿠폰 할인</dt>
                                <dd className="text-primary font-semibold">-{formatPrice(discount)}</dd>
                            </>
                        )}
                        <dt className="text-secondary">결제 금액</dt>
                        <dd className="text-on-surface font-semibold">{formatPrice(paidAmount)}</dd>
                    </>
                )}
                {payment.isError && (
                    <>
                        <dt className="text-secondary">결제 금액</dt>
                        <dd className="text-secondary">예치금 내역에서 확인해 주세요</dd>
                    </>
                )}
                <dt className="text-secondary">결제 수단</dt>
                <dd className="text-on-surface">팀바이 예치금</dd>
                <dt className="text-secondary">결제 일시</dt>
                <dd className="text-on-surface">{formatDateTime(order.paidAt)}</dd>
                {balance !== undefined && (
                    <>
                        <dt className="text-secondary">현재 예치금</dt>
                        <dd className="text-on-surface">{formatPrice(balance)}</dd>
                    </>
                )}
            </OrderSummary>
            {(order.items?.length ?? 0) > 0 && (
                <ul className="flex flex-col divide-y divide-surface-container border-t border-outline-variant">
                    {order.items?.map((item) => (
                        <li key={item.itemId} className="py-space-sm flex items-center justify-between gap-space-md">
                            <div className="min-w-0">
                                <div className="font-body-md text-body-md text-on-surface truncate">{item.productName}</div>
                                <div className="font-caption text-caption text-secondary">
                                    {item.optionName && `옵션: ${item.optionName} · `}수량: {item.quantity}
                                </div>
                            </div>
                            {itemAmount(item) !== null && (
                                <span className="font-label-md text-label-md text-on-surface shrink-0">{formatPrice(itemAmount(item) ?? 0)}</span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            {order.deliveryAddress && (
                <p className="font-body-sm text-body-sm text-secondary">
                    배송지: {order.deliveryAddress.receiverName} · {order.deliveryAddress.address} {order.deliveryAddress.addressDetail}
                </p>
            )}
            <div className="flex flex-col sm:flex-row gap-space-sm">
                <Button
                    label="주문 내역 보기"
                    className="flex-1"
                    href={order.id !== undefined ? ROUTES.order(order.id) : ROUTES.orders}
                    as={Link}
                    variant="secondary"
                />
                <Button label="쇼핑 계속하기" className="flex-1" href={ROUTES.home} as={Link} variant="primary" />
            </div>
        </StatusCard>
    );
}

// BE 스펙에서 이름이 같은 ItemResponse 스키마가 하나로 합쳐져, 생성된 타입에는 개인 주문 항목의 금액 필드(unitPrice·amount)가 없다.
// 주문 항목 금액. 값이 없으면 null(금액 숨김).
function itemAmount(item: OrderDetailItemResponse): number | null {
    if (item.amount !== undefined) return item.amount;
    return item.unitPrice !== undefined && item.quantity !== undefined ? item.unitPrice * item.quantity : null;
}

function OrderCanceled({ order }: { order: OrderDetailResponse }) {
    // 쿠폰을 썼으면 환불은 할인된 결제 금액이다. 주문 상세에는 그 금액이 없어(BE:ISS-42) 결제 서버가 실제로 돌려준 금액을 쓴다.
    // 아직 환불이 반영되지 않았으면(0) 금액 없이 "곧 환불"로 안내한다.
    const payment = useGetByOrder(order.id ?? 0, { query: { enabled: order.id !== undefined && !!order.paidAt } });
    const refunded = payment.data?.data?.refundedAmount;
    return (
        <StatusCard>
            <StatusHeading icon="cancel" title="취소된 주문입니다" muted />
            <OrderSummary order={order}>
                <dt className="text-secondary">취소 일시</dt>
                <dd className="text-on-surface">{formatDateTime(order.canceledAt)}</dd>
            </OrderSummary>
            {order.cancelReason && (
                <p className="font-body-sm text-body-sm text-secondary">{ORDER_CANCEL_MESSAGE[order.cancelReason] ?? '취소된 주문입니다.'}</p>
            )}
            {/* 결제한 뒤 취소된 주문이면 환불 안내 (결제 전 취소는 나간 돈이 없음) */}
            {order.paidAt && (
                <div className="p-space-sm bg-surface-container-low border border-outline-variant font-body-sm text-body-sm flex items-center gap-space-xs">
                    <Icon name="undo" className="text-[18px] text-primary" />
                    {payment.isPending || payment.isFetching
                        ? '환불 금액을 확인하고 있습니다.'
                        : payment.isError
                          ? '환불 금액을 불러오지 못했습니다. 예치금 내역에서 확인해 주세요.'
                          : refunded !== undefined && refunded > 0
                          ? `결제 금액 중 ${formatPrice(refunded)}이 예치금으로 환불되었습니다.`
                          : '결제 금액은 곧 예치금으로 환불됩니다.'}
                    <Link className="ml-auto underline font-semibold text-primary" href={ROUTES.depositHistory}>
                        예치금 내역
                    </Link>
                </div>
            )}
            <div className="flex flex-col sm:flex-row gap-space-sm">
                <Button label="장바구니로 가기" className="flex-1" href={ROUTES.cart} as={Link} variant="primary" />
                <ContinueShopping />
            </div>
        </StatusCard>
    );
}

function StatusCard({ children }: { children: React.ReactNode }) {
    return <Card maxWidth={640} className="mx-auto flex flex-col gap-space-md" variant="blue">{children}</Card>;
}

function StatusHeading({ icon, title, muted = false }: { icon: string; title: string; muted?: boolean }) {
    return (
        <div className="flex items-center gap-space-sm">
            <Icon name={icon} className={`text-[28px] ${muted ? 'text-outline' : 'text-primary'}`} />
            <Heading level={2}>{title}</Heading>
        </div>
    );
}

function OrderSummary({ order, children }: { order: OrderDetailResponse; children: React.ReactNode }) {
    return (
        <dl className="grid grid-cols-[120px_1fr] gap-y-space-xs font-body-md text-body-md">
            <dt className="text-secondary">주문 번호</dt>
            <dd className="text-on-surface font-semibold">{order.orderNumber}</dd>
            <dt className="text-secondary">주문 금액</dt>
            <dd className="text-on-surface font-semibold">{formatPrice(order.totalAmount ?? 0)}</dd>
            {children}
        </dl>
    );
}

function ContinueShopping() {
    return (
        <Button label="쇼핑 계속하기" className="flex-1" href={ROUTES.home} as={Link} variant="secondary" />
    );
}
